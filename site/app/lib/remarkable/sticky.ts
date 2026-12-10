import font from "./font-ems-readability.json";

type Glyph = { a: number; p: number[][][] };
const glyphs = font.glyphs as Record<string, Glyph>;

export type Pt = [number, number];
export type Stroke = { tool: number; color: number; width: number; points: Pt[] };

export const TOOLS = { fineliner: 17, highlighter: 18 } as const;
export const COLORS = { black: 0, white: 2, yellow: 3 } as const;

const SUBSTITUTE: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "—": "-",
  "–": "-",
  "…": "...",
  "→": "->",
  "←": "<-",
  "≤": "<=",
  "≥": ">=",
  "≠": "!=",
  "×": "x",
  "≈": "~",
};

function normalize(text: string) {
  return [...text.normalize("NFKC")].map((c) => SUBSTITUTE[c] ?? (glyphs[c] || c === "\n" ? c : "?")).join("");
}

function wordWidth(word: string, scale: number) {
  let w = 0;
  for (const c of word) w += (glyphs[c]?.a ?? 378) * scale;
  return w;
}

export function wrap(text: string, size: number, maxWidth: number) {
  const scale = size / 1000;
  const space = (glyphs[" "]?.a ?? 250) * scale;
  const lines: string[] = [];
  for (const para of normalize(text).split("\n")) {
    let line = "";
    let width = 0;
    for (const word of para.split(/ +/)) {
      const ww = wordWidth(word, scale);
      if (line && width + space + ww > maxWidth) {
        lines.push(line);
        line = word;
        width = ww;
      } else {
        width += (line ? space : 0) + ww;
        line = line ? `${line} ${word}` : word;
      }
    }
    lines.push(line);
  }
  return lines;
}

export function textStrokes(lines: string[], x: number, y: number, size: number, lineHeight: number): Pt[][] {
  const scale = size / 1000;
  const out: Pt[][] = [];
  lines.forEach((line, i) => {
    let cx = x;
    const baseline = y + size * 0.8 + i * lineHeight;
    for (const c of line) {
      const g = glyphs[c];
      if (!g) continue;
      for (const poly of g.p) out.push(poly.map(([gx, gy]) => [cx + gx * scale, baseline - gy * scale] as Pt));
      cx += g.a * scale;
    }
  });
  return out;
}

export type StickyOptions = { x: number; y: number; width: number; size?: number; pad?: number; penWidth?: number };

export function stickyNote(text: string, { x, y, width, size = 30, pad = 22, penWidth = 11 }: StickyOptions) {
  const lineHeight = size * 1.3;
  const lines = wrap(text, size, width - pad * 2);
  const height = pad * 2 + lines.length * lineHeight - (lineHeight - size);
  const fillWidth = 240;
  const edge = 10;
  const bandCount = Math.max(2, Math.ceil((height - edge * 2) / 26) + 1);
  const bands = Array.from({ length: bandCount }, (_, i) => y + edge + ((height - edge * 2) * i) / (bandCount - 1));
  const strokes: Stroke[] = [];
  for (const by of bands)
    strokes.push({
      tool: TOOLS.highlighter,
      color: COLORS.yellow,
      width: fillWidth,
      points: [
        [x + edge, by],
        [x + width - edge, by],
      ],
    });
  strokes.push({
    tool: TOOLS.fineliner,
    color: COLORS.black,
    width: 6,
    points: [
      [x, y],
      [x + width, y],
      [x + width, y + height],
      [x, y + height],
      [x, y],
    ],
  });
  for (const pts of textStrokes(lines, x + pad, y + pad, size, lineHeight))
    strokes.push({ tool: TOOLS.fineliner, color: COLORS.black, width: penWidth, points: pts });
  return { strokes, height, lines };
}
