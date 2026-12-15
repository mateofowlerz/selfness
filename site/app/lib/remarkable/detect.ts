// biome-ignore lint/suspicious/noExplicitAny: rm6 blocks
export type Block = any;
export type Box = { x0: number; y0: number; x1: number; y1: number };
export type Word = Box & { text: string };
export type Range = [number, number];

export const PAGE_W = 1404;
export const PAGE_H = 1872;
export const HALF = PAGE_W / 2;
export const HIGHLIGHTER = [5, 18];
export const NOT_WRITING = [5, 18, 6, 8, 23];

export function isGreen(color: number, rgba?: number) {
  if (rgba !== undefined && rgba !== 0) {
    const r = (rgba >> 16) & 0xff;
    const g = (rgba >> 8) & 0xff;
    const b = rgba & 0xff;
    if (r || g || b) return g > r + 30 && g > b + 10;
  }
  return color === 4 || color === 10;
}

export function isSendMark(b: Block) {
  if (b.type !== "sceneLineItem" || HIGHLIGHTER.includes(b.item.value.tool)) return false;
  if (!isGreen(b.item.value.color, b.item.value.colorRgba)) return false;
  const ps: { x: number; y: number }[] = b.item.value.points;
  if (ps.length < 4) return false;
  const xs = ps.map((p) => p.x);
  const ys = ps.map((p) => p.y);
  const w = Math.max(...xs) - Math.min(...xs);
  const h = Math.max(...ys) - Math.min(...ys);
  if (w < 12 || h < 12 || w > 300 || h > 300) return false;
  const k = ys.indexOf(Math.max(...ys));
  if (k < 1 || k > ps.length - 2) return false;
  const [s, v, e] = [ps[0], ps[k], ps[ps.length - 1]];
  const down = v.y - s.y;
  const up = v.y - e.y;
  return down > 4 && up > down * 1.2 && v.x > s.x - 8 && e.x > v.x + 5 && e.y < s.y;
}

export const isHighlight = (b: Block) =>
  (b.type === "sceneGlyphItem" || HIGHLIGHTER.includes(b.item.value.tool)) &&
  isGreen(b.item.value.color, b.item.value.colorRgba);

export function isPink(color: number, rgba?: number) {
  if (rgba !== undefined && rgba !== 0) {
    const r = (rgba >> 16) & 0xff;
    const g = (rgba >> 8) & 0xff;
    const b = rgba & 0xff;
    if (r || g || b) return r > g + 40 && b > g + 10;
  }
  return color === 5 || color === 12;
}

export const isCite = (b: Block) =>
  (b.type === "sceneGlyphItem" || HIGHLIGHTER.includes(b.item.value.tool)) &&
  isPink(b.item.value.color, b.item.value.colorRgba);

export const isWriting = (b: Block) =>
  b.type === "sceneLineItem" && !NOT_WRITING.includes(b.item.value.tool) && !isSendMark(b);

export function authorOf(page: { blocks: Block[] }, b: Block): string | undefined {
  const authors: Map<number, string> = page.blocks.find((x: Block) => x.type === "authorIds")?.authors ?? new Map();
  return authors.get(b.item.itemId.authorId)?.toLowerCase();
}

export const visibleItems = (page: { blocks: Block[] }): Block[] =>
  page.blocks.filter((b: Block) => (b.type === "sceneLineItem" || b.type === "sceneGlyphItem") && b.item.value);

export function boxOf(b: Block): Box {
  if (b.type === "sceneGlyphItem") {
    const rs = b.item.value.rectangles;
    return {
      x0: Math.min(...rs.map((r: Block) => r.x)),
      y0: Math.min(...rs.map((r: Block) => r.y)),
      x1: Math.max(...rs.map((r: Block) => r.x + r.w)),
      y1: Math.max(...rs.map((r: Block) => r.y + r.h)),
    };
  }
  const ps = b.item.value.points;
  return {
    x0: Math.min(...ps.map((p: Block) => p.x)),
    y0: Math.min(...ps.map((p: Block) => p.y)),
    x1: Math.max(...ps.map((p: Block) => p.x)),
    y1: Math.max(...ps.map((p: Block) => p.y)),
  };
}

export const union = (a: Box, b: Box): Box => ({
  x0: Math.min(a.x0, b.x0),
  y0: Math.min(a.y0, b.y0),
  x1: Math.max(a.x1, b.x1),
  y1: Math.max(a.y1, b.y1),
});

export function clusterByY<T>(items: T[], box: (t: T) => Box, gap: number) {
  const sorted = [...items].sort((a, b) => box(a).y0 - box(b).y0);
  const clusters: { items: T[]; box: Box }[] = [];
  for (const it of sorted) {
    const b = box(it);
    const last = clusters[clusters.length - 1];
    if (last && b.y0 <= last.box.y1 + gap) {
      last.items.push(it);
      last.box = union(last.box, b);
    } else clusters.push({ items: [it], box: b });
  }
  return clusters;
}

export function passages(glyphs: Block[]) {
  const sorted = [...glyphs].sort((a, b) => (a.item.value.start ?? 0) - (b.item.value.start ?? 0));
  const out: { text: string; box: Box }[] = [];
  let end = Number.NEGATIVE_INFINITY;
  for (const g of sorted) {
    const v = g.item.value;
    const last = out[out.length - 1];
    if (last && v.start !== undefined && v.start <= end + 3) {
      last.text += ` ${v.text}`;
      last.box = union(last.box, boxOf(g));
    } else out.push({ text: v.text, box: boxOf(g) });
    end = Math.max(end, (v.start ?? 0) + v.length);
  }
  return out;
}

export function highlightBoxes(triggers: Block[]): Box[] {
  return [
    ...triggers
      .filter((b) => b.type === "sceneGlyphItem")
      .flatMap((g) => g.item.value.rectangles.map((r: Block) => ({ x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h }))),
    ...triggers.filter((b) => b.type === "sceneLineItem" && !isSendMark(b)).map(boxOf),
  ];
}

export function findQuestions(triggers: Block[], writing: Block[]) {
  const near = [...highlightBoxes(triggers), ...triggers.filter(isSendMark).map(boxOf)];
  const hl = near.length ? near.reduce(union) : { x0: -HALF, y0: 0, x1: HALF, y1: PAGE_H };
  const questions = clusterByY(writing, boxOf, 45)
    .filter((c) => c.box.x1 - c.box.x0 > 25 || c.box.y1 - c.box.y0 > 25)
    .filter((c) => c.box.y0 < hl.y1 + 220 && c.box.y1 > hl.y0 - 220)
    .map((c, i) => ({ id: `Q${i + 1}`, box: c.box, strokes: c.items }));
  return { questions, hl };
}

export function mainTextRight(words: Word[]) {
  if (!words.length) return HALF - 360;
  const covered = new Uint8Array(PAGE_W);
  for (const w of words)
    for (let x = Math.max(0, Math.floor(w.x0 + HALF)); x < Math.min(PAGE_W, Math.ceil(w.x1 + HALF)); x++)
      covered[x] = 1;
  for (let x = HALF; x < PAGE_W; x++) {
    if (covered[x]) continue;
    let end = x;
    while (end < PAGE_W && !covered[end]) end++;
    if (end - x >= 20) return x - HALF;
    x = end;
  }
  return HALF - 5;
}

export type Column = { x: number; width: number; inMargin: boolean };

export function noteColumn(words: Word[]): Column {
  const x = mainTextRight(words) + 22;
  const width = HALF - 14 - x;
  return width >= 230 ? { x, width, inMargin: true } : { x: -HALF + 60, width: PAGE_W - 120, inMargin: false };
}

export function marginText(words: Word[]) {
  const right = mainTextRight(words);
  return words.filter((w) => w.x0 > right + 10).map(({ x0, y0, x1, y1 }) => ({ x0, y0: y0 - 6, x1, y1: y1 + 6 }));
}

export function freeSlot(want: number, height: number, blocked: Range[]) {
  const fits = (y: number) =>
    y >= 12 && y + height <= PAGE_H - 12 && blocked.every(([a, b]) => y + height < a - 10 || y > b + 10);
  const candidates = [want, ...blocked.flatMap(([a, b]) => [b + 12, a - height - 12])]
    .map((y) => Math.max(12, Math.min(y, PAGE_H - height - 12)))
    .sort((p, q) => Math.abs(p - want) - Math.abs(q - want));
  return candidates.find(fits) ?? Math.max(12, Math.min(want, PAGE_H - height - 12));
}

export function parseBboxHtml(html: string): { words: Word[]; pointWidth: number } {
  const size = html.match(/<page width="([\d.]+)" height="([\d.]+)"/);
  const pw = size ? Number(size[1]) : 445;
  const scale = PAGE_W / pw;
  const words: Word[] = [
    ...html.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g),
  ].map((m) => ({
    x0: Number(m[1]) * scale - HALF,
    y0: Number(m[2]) * scale,
    x1: Number(m[3]) * scale - HALF,
    y1: Number(m[4]) * scale,
    text: m[5],
  }));
  return { words, pointWidth: pw };
}

export function reasonOf(err: unknown) {
  const m = String((err as Error)?.message ?? err);
  if (/reMarkable/i.test(m)) return /429|Too Many/i.test(m) ? "reMarkable cloud is busy" : "reMarkable cloud error";
  if (/usage|limit|rate|429|overloaded/i.test(m)) return "Claude usage limit or overload";
  if (/401|403|auth|token|login/i.test(m)) return "Claude login problem";
  if (/timed? ?out|ETIMEDOUT|SIGTERM/i.test(m)) return "Claude timed out";
  if (/JSON/i.test(m)) return "Claude gave an unreadable reply";
  return "unexpected error";
}

export const isThrottle = (e: unknown) => /429|Too Many Requests/i.test(String((e as Error)?.message ?? e));

export function nextBackoff(prevMs: number) {
  return Math.min(prevMs ? prevMs * 2 : 30_000, 10 * 60_000);
}

export function inMargin(b: Box, words: Word[]) {
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  if (w > 80 && h < 15) return false;
  return !words.some((t) => b.x0 < t.x1 - 2 && b.x1 > t.x0 + 2 && b.y0 < t.y1 - 2 && b.y1 > t.y0 + 2);
}

export function checkedWriting(writing: Block[], marks: Block[], reach = 300) {
  const checks = marks.map(boxOf);
  return writing.filter((w) => {
    const x = boxOf(w);
    return checks.some((c) => x.y1 > c.y0 - reach && x.y0 < c.y1 + reach);
  });
}
