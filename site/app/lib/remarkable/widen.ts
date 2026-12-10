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
