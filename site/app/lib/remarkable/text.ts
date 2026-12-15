const WPM = 230;

export const countWords = (text: string) => text.split(/\s+/).filter((w) => /\w/.test(w)).length;

export function readTime(words: number) {
  const minutes = Math.max(1, Math.round(words / WPM));
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export const READ_TIME_SUFFIX = / · (?:\d+ h(?: \d+ min)?|\d+ min)$/;

export async function pdfText(pdf: Uint8Array, maxPages = 300) {
  const worker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await getDocument({ data: new Uint8Array(pdf) }).promise;
  const meta = (await doc.getMetadata().catch(() => null)) as { info?: { Title?: string } } | null;
  let firstPages = "";
  const lines: { page: number; text: string }[] = [];
  const pages = Math.min(doc.numPages, maxPages);
  for (let n = 1; n <= pages; n++) {
    const items = (await (await doc.getPage(n)).getTextContent()).items as { str?: string; hasEOL?: boolean }[];
    if (n <= 2) firstPages += `${items.map((i) => i.str ?? "").join(" ")}\n`;
    let line = "";
    for (const item of [...items, { str: "", hasEOL: true }]) {
      line += item.str ?? "";
      if (!item.hasEOL) continue;
      if (line.trim()) lines.push({ page: n, text: line });
      line = "";
    }
  }
  const end = lines.findIndex(
    (l, i) =>
      l.page > 2 &&
      /^(?:\d+\.?)?(references|bibliography|workscited)$/i.test(l.text.replace(/\s+/g, "")) &&
      lines
        .slice(i + 1, i + 9)
        .filter((x) => /\b(19|20)\d{2}\b/.test(x.text)).length >= 2,
  );
  const words = (end < 0 ? lines : lines.slice(0, end)).reduce((sum, l) => sum + countWords(l.text), 0);
  return { words, firstPages, metaTitle: meta?.info?.Title?.trim() || undefined };
}

export function looksLikeId(title: string) {
  const t = title.trim();
  if (!t) return true;
  if (/^arxiv[\s:]*\d{4}\.\d{4,5}/i.test(t)) return true;
  if (/^[0-9a-f]{16,}$/i.test(t)) return true;
  if (/^[\w.-]+$/.test(t) && /\d/.test(t) && !/\s/.test(t)) return true;
  if (/^[\w-]+\.\w{2,}$/.test(t)) return true;
  if ((t.match(/[a-z]/gi)?.length ?? 0) < t.length * 0.5) return true;
  return false;
}
