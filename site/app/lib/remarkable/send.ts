import { classify, titleFromText } from "./classify";
import { extract } from "./extract";
import { type MarkResult, markRead } from "./mark";
import { renderPdf } from "./render";
import { countWords, looksLikeId, pdfText, readTime } from "./text";
import { findExisting, uploadPdf, visibleNameOf } from "./upload";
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
  if (!dryRun) {
    const text = plain;
    folder = await classify({
      title: doc.title,
      byline: doc.byline,
      source: doc.kind === "html" ? doc.source : doc.url,
      text,
    });
    await uploadPdf(minutes ? `${visibleNameOf(doc.title).slice(0, 105).trim()} · ${minutes}` : doc.title, pdf, { title: doc.title, authors }, folder ?? undefined);
    markedRead = await markRead(doc);
  }
  return {
    title: doc.title,
    byline: doc.byline,
    kind: doc.kind,
    duplicate: null,
    folder,
    bytes: pdf.byteLength,
    readTime: minutes,
    pdf,
    markedRead,
  };
}
