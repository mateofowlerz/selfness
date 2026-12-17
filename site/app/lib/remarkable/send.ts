import { classify, folderOptions, titleFromText } from "./classify";
import { extract } from "./extract";
import { type MarkResult, markRead } from "./mark";
import { renderPdf } from "./render";
import { countWords, looksLikeId, pdfText, readTime } from "./text";
import { findExisting, listFolders, uploadPdf, visibleNameOf } from "./upload";
import { hasNoteMargin, widenPdf } from "./widen";

export async function sendToRemarkable(url: string, { raw = false, dryRun = false, force = false } = {}) {
  const doc = await extract(url, { raw });
  const info = doc.kind === "pdf" ? await pdfText(doc.pdf).catch(() => null) : null;
  const plain = doc.kind === "html" ? doc.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") : (info?.firstPages ?? "");
  if (looksLikeId(doc.title)) {
    const better =
      info?.metaTitle && !looksLikeId(info.metaTitle) ? info.metaTitle : await titleFromText(plain, doc.title);
    if (better) doc.title = better;
  }
  const words = doc.kind === "html" ? countWords(plain) : (info?.words ?? 0);
  const minutes = words ? readTime(words) : null;
  if (!dryRun && !force) {
    const existing = await findExisting(doc.title);
    if (existing)
      return {
        title: doc.title,
        byline: doc.byline,
        kind: doc.kind,
        duplicate: existing,
        bytes: 0,
        pdf: new Uint8Array(),
      };
  }
  const pdf =
    doc.kind === "pdf" ? ((await hasNoteMargin(doc.pdf)) ? doc.pdf : await widenPdf(doc.pdf)) : await renderPdf(doc);
  const authors = doc.byline ? doc.byline.split(", ") : undefined;
  let markedRead: MarkResult | undefined;
  let folder: string | null = null;
  let ask: { id: string; proposed: string | null; folders: string[] } | null = null;
  if (!dryRun) {
    const folders = await listFolders().catch(() => []);
    const options = folderOptions(folders);
    const picked = await classify(
      { title: doc.title, byline: doc.byline, source: doc.kind === "html" ? doc.source : doc.url, text: plain },
      options,
    );
    folder = picked?.folder ?? null;
    const name = minutes ? `${visibleNameOf(doc.title).slice(0, 105).trim()} · ${minutes}` : doc.title;
    const uploaded = await uploadPdf(name, pdf, { title: doc.title, authors }, folder ?? undefined);
    if (picked && picked.folder === null)
      ask = { id: uploaded.id, proposed: picked.proposed, folders: options.map((o) => o.folder) };
    markedRead = await markRead(doc);
  }
  return {
    title: doc.title,
    byline: doc.byline,
    kind: doc.kind,
    duplicate: null,
    folder,
    ask,
    bytes: pdf.byteLength,
    readTime: minutes,
    pdf,
    markedRead,
  };
}
