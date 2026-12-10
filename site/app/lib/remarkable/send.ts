import { extract } from "./extract";
import { type MarkResult, markRead } from "./mark";
import { renderPdf } from "./render";
import { uploadPdf } from "./upload";
import { widenPdf } from "./widen";

export async function sendToRemarkable(url: string, { raw = false, dryRun = false } = {}) {
  const doc = await extract(url, { raw });
  const pdf = doc.kind === "pdf" ? await widenPdf(doc.pdf) : await renderPdf(doc);
  const authors = doc.byline ? doc.byline.split(", ") : undefined;
  let markedRead: MarkResult | undefined;
  if (!dryRun) {
    await uploadPdf(doc.title, pdf, { title: doc.title, authors });
    markedRead = await markRead(doc);
  }
  return { title: doc.title, byline: doc.byline, kind: doc.kind, bytes: pdf.byteLength, pdf, markedRead };
}
