import { GenerationError, remarkable } from "rmapi-js";

const FOLDER = process.env.REMARKABLE_FOLDER ?? "Reading";

export async function uploadPdf(name: string, pdf: Uint8Array, meta: { title?: string; authors?: string[] } = {}) {
  const token = process.env.REMARKABLE_DEVICE_TOKEN;
  if (!token) throw new Error("REMARKABLE_DEVICE_TOKEN is not set");
  const api = await remarkable(token);
  const visibleName = name
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  for (let attempt = 0; ; attempt++) {
    try {
      const items = await api.listItems(attempt > 0);
      let folder = items.find((i) => i.type === "CollectionType" && i.visibleName === FOLDER && !i.parent)?.id;
      if (!folder) folder = (await api.putFolder(FOLDER, {}, attempt > 0)).id;
      return await api.putPdf(visibleName, pdf, { parent: folder, title: meta.title, authors: meta.authors });
    } catch (err) {
      if (err instanceof GenerationError && attempt < 4) continue;
      throw err;
    }
  }
}
