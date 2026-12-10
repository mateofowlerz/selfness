import { classify } from "./classify";
import { extract } from "./extract";
import { type MarkResult, markRead } from "./mark";
import { renderPdf } from "./render";
import { findExisting, uploadPdf } from "./upload";
import { hasNoteMargin, widenPdf } from "./widen";

export async function sendToRemarkable(url: string, { raw = false, dryRun = false, force = false } = {}) {
  const doc = await extract(url, { raw });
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
  if (!dryRun) {
    const text = doc.kind === "html" ? doc.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") : "";
    folder = await classify({
      title: doc.title,
      byline: doc.byline,
      source: doc.kind === "html" ? doc.source : doc.url,
      text,
    });
    await uploadPdf(doc.title, pdf, { title: doc.title, authors }, folder ?? undefined);
    markedRead = await markRead(doc);
  }
  return {
    title: doc.title,
    byline: doc.byline,
    kind: doc.kind,
    duplicate: null,
    folder,
    bytes: pdf.byteLength,
    pdf,
    markedRead,
  };
}
