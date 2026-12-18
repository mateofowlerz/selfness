import { auth, GenerationError, session } from "rmapi-js";
import { READ_TIME_SUFFIX } from "./text";

const FOLDER = process.env.REMARKABLE_FOLDER ?? "Reading";

export const visibleNameOf = (name: string) =>
  name
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

let cached: { api: ReturnType<typeof session>; until: number } | null = null;

function expiryOf(token: string) {
  try {
    const exp = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp;
    return typeof exp === "number" ? exp * 1000 : Date.now() + 30 * 60_000;
  } catch {
    return Date.now() + 30 * 60_000;
  }
}

async function client() {
  if (cached && Date.now() < cached.until) return cached.api;
  const token = process.env.REMARKABLE_DEVICE_TOKEN;
  if (!token) throw new Error("REMARKABLE_DEVICE_TOKEN is not set");
  const waits = [2_000, 5_000, 10_000, 20_000];
  for (let attempt = 0; ; attempt++) {
    try {
      const sessionToken = await auth(token);
      const api = session(sessionToken);
      cached = { api, until: Math.min(expiryOf(sessionToken) - 10 * 60_000, Date.now() + 60 * 60_000) };
      return api;
    } catch (err) {
      if (attempt >= waits.length) throw err;
      await new Promise((r) => setTimeout(r, waits[attempt]));
    }
  }
}

const isAuthError = (err: unknown) => /\b401\b|unauthori[sz]ed|expired/i.test(String((err as Error)?.message ?? err));

export async function findExisting(name: string) {
  let api = await client();
  const items = await api.listItems(true).catch(async (err) => {
    if (!isAuthError(err)) throw err;
    cached = null;
    api = await client();
    return api.listItems(true);
  });
  const wanted = visibleNameOf(name).toLowerCase();
  const doc = items.find(
    (i) =>
      i.type === "DocumentType" &&
      i.parent !== "trash" &&
      i.visibleName
        .replace(READ_TIME_SUFFIX, "")
        .replace(/^\d+ · /, "")
        .toLowerCase() === wanted,
  );
  if (!doc) return null;
  const folder = items.find((i) => i.id === doc.parent)?.visibleName;
  return { name: doc.visibleName, folder: folder ?? "your library" };
}

export async function uploadPdf(
  name: string,
  pdf: Uint8Array,
  meta: { title?: string; authors?: string[] } = {},
  folderName: string = FOLDER,
) {
  let api = await client();
  const visibleName = visibleNameOf(name);
  for (let attempt = 0; ; attempt++) {
    try {
      const items = await api.listItems(attempt > 0);
      let folder = items.find((i) => i.type === "CollectionType" && i.visibleName === folderName && !i.parent)?.id;
      if (!folder) folder = (await api.putFolder(folderName, {}, attempt > 0)).id;
      return await api.putPdf(visibleName, pdf, { parent: folder, title: meta.title, authors: meta.authors });
    } catch (err) {
      if (err instanceof GenerationError && attempt < 4) continue;
      if (isAuthError(err) && attempt < 1) {
        cached = null;
        api = await client();
        continue;
      }
      throw err;
    }
  }
}

export async function listFolders() {
  let api = await client();
  const items = await api.listItems().catch(async (err) => {
    if (!isAuthError(err)) throw err;
    cached = null;
    api = await client();
    return api.listItems();
  });
  return items
    .filter((i) => i.type === "CollectionType" && !i.parent)
    .map((f) => ({
      name: f.visibleName,
      titles: items
        .filter((i) => i.type === "DocumentType" && i.parent === f.id)
        .map((i) => i.visibleName.replace(READ_TIME_SUFFIX, "").replace(/^\d+[a-z]? · /, "")),
    }));
}

export async function listDocuments() {
  let api = await client();
  const items = await api.listItems(true).catch(async (err) => {
    if (!isAuthError(err)) throw err;
    cached = null;
    api = await client();
    return api.listItems(true);
  });
  const names = new Map(items.map((i) => [i.id, i.visibleName]));
  return items
    .filter((i) => i.type === "DocumentType" && i.parent !== "trash")
    .map((i) => ({
      id: i.id,
      name: i.visibleName,
      title: i.visibleName.replace(READ_TIME_SUFFIX, "").replace(/^\d+[a-z]? · /, ""),
      folder: (i.parent && names.get(i.parent)) || "your library",
      lastModified: Number(i.lastModified ?? 0),
    }));
}

export async function moveToFolder(id: string, folderName: string) {
  let api = await client();
  for (let attempt = 0; ; attempt++) {
    try {
      const items = await api.listItems(true);
      const doc = items.find((i) => i.id === id && i.type === "DocumentType");
      if (!doc) throw new Error("document not found");
      let folder = items.find((i) => i.type === "CollectionType" && i.visibleName === folderName && !i.parent)?.id;
      const created = !folder;
      if (!folder) folder = (await api.putFolder(folderName, {}, true)).id;
      await api.move(doc, folder, true);
      return { name: doc.visibleName, folder: folderName, created };
    } catch (err) {
      if (err instanceof GenerationError && attempt < 4) continue;
      if (isAuthError(err) && attempt < 1) {
        cached = null;
        api = await client();
        continue;
      }
      throw err;
    }
  }
}
