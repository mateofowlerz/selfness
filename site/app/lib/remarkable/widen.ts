import { PDFDocument } from "pdf-lib";

const EXTRA = 0.27;

export async function widenPdf(pdf: Uint8Array) {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false });
  } catch {
    return pdf;
  }
  for (const page of doc.getPages()) {
    const { x, y, width, height } = page.getCropBox();
    const rotation = (((page.getRotation().angle % 360) + 360) % 360) as 0 | 90 | 180 | 270;
    const sideways = rotation === 90 || rotation === 270;
    const extra = (sideways ? height : width) * EXTRA;
    const box =
      rotation === 90
        ? [x, y, width, height + extra]
        : rotation === 180
          ? [x - extra, y, width + extra, height]
          : rotation === 270
            ? [x, y - extra, width, height + extra]
            : [x, y, width + extra, height];
    const [bx, by, bw, bh] = box;
    page.setMediaBox(bx, by, bw, bh);
    page.setCropBox(bx, by, bw, bh);
    page.setTrimBox(bx, by, bw, bh);
    page.setBleedBox(bx, by, bw, bh);
    page.setArtBox(bx, by, bw, bh);
  }
  return doc.save();
}

export async function hasNoteMargin(pdf: Uint8Array) {
  try {
    const worker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await getDocument({ data: new Uint8Array(pdf) }).promise;
    const numbers = [...Array(doc.numPages).keys()].map((i) => i + 1);
    const sample = (numbers.length > 1 ? numbers.slice(1) : numbers).slice(0, 6);
    const ends: [number, number][] = [];
    for (const n of sample) {
      const page = await doc.getPage(n);
      const width = page.getViewport({ scale: 1 }).width;
      for (const item of (await page.getTextContent()).items as { str?: string; width: number; transform: number[] }[])
        if (item.str?.trim()) ends.push([(item.transform[4] + item.width) / width, item.str.length]);
    }
    if (ends.length < 20) return false;
    ends.sort((a, b) => a[0] - b[0]);
    const total = ends.reduce((sum, [, n]) => sum + n, 0);
    let seen = 0;
    for (const [x, n] of ends) {
      seen += n;
      if (seen >= total * 0.75) return 1 - x >= 0.22;
    }
    return false;
  } catch (err) {
    console.error("margin check failed", err);
    return false;
  }
}
