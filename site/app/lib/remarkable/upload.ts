import { GenerationError, remarkable } from "rmapi-js";

const FOLDER = process.env.REMARKABLE_FOLDER ?? "Reading";

export const visibleNameOf = (name: string) =>
  name
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

async function client() {
  const token = process.env.REMARKABLE_DEVICE_TOKEN;
  if (!token) throw new Error("REMARKABLE_DEVICE_TOKEN is not set");
  return remarkable(token);
}

export async function findExisting(name: string) {
  const api = await client();
  const items = await api.listItems(true);
  const wanted = visibleNameOf(name).toLowerCase();
  const doc = items.find(
    (i) => i.type === "DocumentType" && i.parent !== "trash" && i.visibleName.toLowerCase() === wanted,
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
  const api = await client();
  const visibleName = visibleNameOf(name);
  for (let attempt = 0; ; attempt++) {
    try {
      const items = await api.listItems(attempt > 0);
      let folder = items.find((i) => i.type === "CollectionType" && i.visibleName === folderName && !i.parent)?.id;
      if (!folder) folder = (await api.putFolder(folderName, {}, attempt > 0)).id;
      return await api.putPdf(visibleName, pdf, { parent: folder, title: meta.title, authors: meta.authors });
    } catch (err) {
      if (err instanceof GenerationError && attempt < 4) continue;
      throw err;
    }
  }
}
