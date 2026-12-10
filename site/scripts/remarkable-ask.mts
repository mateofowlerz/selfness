import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Resvg } from "@resvg/resvg-js";
import { crdtKey, type Entry, GenerationError, HashNotFoundError, remarkable } from "rmapi-js";
import { PageEditor } from "../app/lib/remarkable/editor";
import { stickyNote } from "../app/lib/remarkable/sticky";

const run = promisify(execFile);
const HOME = process.env.HOME as string;
const CFG = process.env.RM_CONFIG_DIR ?? join(HOME, ".config/rmsend");
const STATE_FILE = process.env.RM_STATE_FILE ?? join(CFG, "ask-state.json");
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";
const PAGE_W = 1404;
const PAGE_H = 1872;
const HALF = PAGE_W / 2;
const QUIET_MS = Number(process.env.QUIET_MS ?? 60_000);
const QUESTION_WINDOW_MS = 20 * 60_000;

const cfg = (f: string, env: string) => process.env[env]?.trim() || readFileSync(join(CFG, f), "utf8").trim();
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

type Range = [number, number];
type DocState = {
  hash: string;
  seen: Record<string, string[]>;
  notes: Record<string, Range[]>;
  answered?: Record<string, { x0: number; y0: number; x1: number; y1: number }[]>;
};
type State = { docs: Record<string, DocState> };
function loadState(): State | null {
  for (const f of [STATE_FILE, `${STATE_FILE}.bak`]) {
    if (!existsSync(f)) continue;
    try {
      return JSON.parse(readFileSync(f, "utf8"));
    } catch {
      log(`state file ${f} is unreadable, trying backup`);
    }
  }
  return null;
}
const loaded = loadState();
const state: State = loaded ?? { docs: {} };
const firstRun = !loaded;
const save = () => {
  if (existsSync(STATE_FILE)) copyFileSync(STATE_FILE, `${STATE_FILE}.bak`);
  writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state));
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
};

const LANE = process.env.RM_LANE === "test" ? "test" : "prod";
const inLane = (name: string) => name.startsWith("[test]") === (LANE === "test");
const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = createHash("sha1")
  .update(
    ["remarkable-ask.mts", "../app/lib/remarkable/editor.ts", "../app/lib/remarkable/sticky.ts"]
      .map((f) => readFileSync(join(HERE, f), "utf8"))
      .join(""),
  )
  .digest("hex")
  .slice(0, 10);

const deviceToken = cfg("device-token", "REMARKABLE_DEVICE_TOKEN");
let api = await remarkable(deviceToken);
let apiAt = Date.now();
const isAuthError = (e: unknown) => /401|expired|notification socket/i.test(String((e as Error)?.message ?? e));
async function renewSession(reason: string) {
  api = await remarkable(deviceToken);
  apiAt = Date.now();
  log(`renewed reMarkable session (${reason})`);
}
async function onError(where: string, e: unknown) {
  if (isAuthError(e))
    await renewSession(`${where} auth error`).catch((err) => log("renew failed", err?.message ?? err));
  else log(`${where} error`, (e as Error)?.message ?? e);
}
setInterval(() => {
  if (Date.now() - apiAt > 3 * 60 * 60_000)
    renewSession("scheduled").catch((err) => log("renew failed", err?.message ?? err));
}, 10 * 60_000);
const authorUuid = cfg("author-uuid", "REMARKABLE_AUTHOR_UUID").toLowerCase();

// biome-ignore lint/suspicious/noExplicitAny: rm6 blocks
type Block = any;
type Box = { x0: number; y0: number; x1: number; y1: number };
type Word = Box & { text: string };

const firstSeen = new Map<string, number>();
const POKE_MS = Number(process.env.POKE_MS ?? 10_000);
const ACTIVE_MS = 30 * 60_000;
const IDLE_POKE_MS = 60_000;
let lastIdlePoke = 0;
const activity = new Map<string, { at: number; pageId?: string }>();
let pokeTarget: { docId: string; pageId: string } | undefined;
const timers = new Map<string, NodeJS.Timeout>();
const pendingKeys = new Map<string, string>();

function isGreen(color: number, rgba?: number) {
  if (rgba !== undefined && rgba !== 0) {
    const r = (rgba >> 16) & 0xff;
    const g = (rgba >> 8) & 0xff;
    const b = rgba & 0xff;
    if (r || g || b) return g > r + 30 && g > b + 10;
  }
  return color === 4 || color === 10;
}

const HIGHLIGHTER = [5, 18];

function isSendMark(b: Block) {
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
const NOT_WRITING = [5, 18, 6, 8, 23];

function isOurs(page: { blocks: Block[] }, b: Block) {
  const authors: Map<number, string> = page.blocks.find((x: Block) => x.type === "authorIds")?.authors ?? new Map();
  return authors.get(b.item.itemId.authorId)?.toLowerCase() === authorUuid;
}

const pageIds = (content: Block): string[] =>
  content.pages ?? content.cPages?.pages?.filter((p: Block) => !p.deleted).map((p: Block) => p.id) ?? [];

function boxOf(b: Block): Box {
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

const union = (a: Box, b: Box): Box => ({
  x0: Math.min(a.x0, b.x0),
  y0: Math.min(a.y0, b.y0),
  x1: Math.max(a.x1, b.x1),
  y1: Math.max(a.y1, b.y1),
});

function clusterByY<T>(items: T[], box: (t: T) => Box, gap: number) {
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

function passages(glyphs: Block[]) {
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

async function pdfWords(pdfPath: string, pageNo: number) {
  const out = join(pdfPath, `../bbox-${pageNo}.html`);
  await run("pdftotext", ["-f", String(pageNo), "-l", String(pageNo), "-bbox", pdfPath, out]);
  const html = readFileSync(out, "utf8");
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

async function pageImage(
  dir: string,
  pdfPath: string,
  pageNo: number,
  pointWidth: number,
  highlights: Box[],
  writing: Block[],
  labels: { text: string; box: Box }[],
  crop: Box,
) {
  const dpi = (PAGE_W / pointWidth) * 72;
  await run("pdftoppm", [
    "-f",
    String(pageNo),
    "-l",
    String(pageNo),
    "-r",
    dpi.toFixed(2),
    "-png",
    "-singlefile",
    pdfPath,
    join(dir, "bg"),
  ]);
  const left = Math.min(-HALF, ...writing.map((b) => boxOf(b).x0 - 20));
  const right = Math.max(HALF, ...writing.map((b) => boxOf(b).x1 + 20), ...labels.map((l) => l.box.x1 + 80));
  const width = Math.ceil(right - left);
  const svg = [
    ...highlights.map(
      (h) =>
        `<rect x="${h.x0 - left}" y="${h.y0}" width="${h.x1 - h.x0}" height="${h.y1 - h.y0}" fill="rgba(80,200,80,0.35)"/>`,
    ),
    ...writing.map(
      (b) =>
        `<polyline fill="none" stroke="#1030c0" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" points="${b.item.value.points.map((p: Block) => `${(p.x - left).toFixed(1)},${p.y.toFixed(1)}`).join(" ")}"/>`,
    ),
    ...labels.map(
      (l) =>
        `<rect x="${l.box.x0 - left - 6}" y="${l.box.y0 - 6}" width="${l.box.x1 - l.box.x0 + 12}" height="${l.box.y1 - l.box.y0 + 12}" fill="none" stroke="red" stroke-width="2"/><text x="${l.box.x1 - left + 10}" y="${l.box.y0 + 28}" font-size="30" font-family="sans-serif" font-weight="bold" fill="red">${l.text}</text>`,
    ),
  ].join("");
  const bg = readFileSync(join(dir, "bg.png")).toString("base64");
  const y0 = Math.max(0, crop.y0 - 160);
  const y1 = Math.min(PAGE_H, crop.y1 + 160);
  const doc = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${y1 - y0}" viewBox="0 ${y0} ${width} ${y1 - y0}"><rect x="0" y="0" width="${width}" height="${PAGE_H}" fill="#fff"/><image x="${-HALF - left}" y="0" width="${PAGE_W}" height="${PAGE_H}" preserveAspectRatio="none" xlink:href="data:image/png;base64,${bg}"/>${svg}</svg>`;
  const png = new Resvg(doc, { font: { loadSystemFonts: true }, fitTo: { mode: "original" } }).render().asPng();
  writeFileSync(join(dir, "page.png"), png);
}

async function askClaude(dir: string, prompt: string) {
  const image = readFileSync(join(dir, "page.png")).toString("base64");
  const message = {
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
        { type: "text", text: prompt },
      ],
    },
  };
  const child = execFile(
    CLAUDE,
    [
      "-p",
      "--model",
      process.env.ASK_MODEL ?? "sonnet",
      "--effort",
      process.env.ASK_EFFORT ?? "medium",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--tools",
      "WebSearch,WebFetch",
      "--allowedTools",
      "WebSearch,WebFetch",
    ],
    { cwd: dir, timeout: 240_000, maxBuffer: 16 << 20, env: { ...process.env, ANTHROPIC_API_KEY: "" } },
  );
  const out: string[] = [];
  child.stdout?.on("data", (d) => out.push(String(d)));
  child.stdin?.end(`${JSON.stringify(message)}\n`);
  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`claude exited ${code}`))));
  });
  const result = out
    .join("")
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l))
    .find((m) => m.type === "result");
  const json = String(result?.result ?? "").match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error(`no JSON in reply: ${String(result?.result ?? "").slice(0, 200)}`);
  const parsed = JSON.parse(json) as Record<string, string>;
  for (const k of Object.keys(parsed))
    parsed[k] = String(parsed[k])
      .replace(/\*\*|__|`/g, "")
      .trim();
  return parsed;
}

function mainTextRight(words: Word[]) {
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

function noteColumn(words: Word[]) {
  const x = mainTextRight(words) + 22;
  const width = HALF - 14 - x;
  return width >= 230 ? { x, width, inMargin: true } : { x: -HALF + 60, width: PAGE_W - 120, inMargin: false };
}

function marginText(words: Word[]) {
  const right = mainTextRight(words);
  return words.filter((w) => w.x0 > right + 10).map(({ x0, y0, x1, y1 }) => ({ x0, y0: y0 - 6, x1, y1: y1 + 6 }));
}

function freeSlot(want: number, height: number, blocked: Range[]) {
  const fits = (y: number) =>
    y >= 12 && y + height <= PAGE_H - 12 && blocked.every(([a, b]) => y + height < a - 10 || y > b + 10);
  const candidates = [want, ...blocked.flatMap(([a, b]) => [b + 12, a - height - 12])]
    .map((y) => Math.max(12, Math.min(y, PAGE_H - height - 12)))
    .sort((p, q) => Math.abs(p - want) - Math.abs(q - want));
  return candidates.find(fits) ?? Math.max(12, Math.min(want, PAGE_H - height - 12));
}

async function writeNotes(
  docId: string,
  pageId: string,
  words: Word[],
  notes: { text: string; anchor: Box }[],
  avoid: Box[],
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const doc = (await api.listItems(true)).find((i) => i.id === docId);
      if (!doc) return;
      const page = (await api.getRmPage(doc, pageId)) as Block;
      if (!page) return;
      const ed = new PageEditor(page, authorUuid);
      const docState = state.docs[docId];
      const col = noteColumn(words);
      const blocked: Range[] = [
        ...(docState.notes[pageId] ?? []),
        ...avoid.filter((b) => b.x1 > col.x && b.x0 < col.x + col.width).map((b) => [b.y0, b.y1] as Range),
      ];
      const placed: Range[] = [];
      const ids: ReturnType<PageEditor["addStrokes"]> = [];
      for (const n of notes.sort((a, b) => a.anchor.y0 - b.anchor.y0)) {
        const probe = stickyNote(n.text, { x: col.x, y: 0, width: col.width, size: 24, pad: 16, penWidth: 9 });
        const want = col.inMargin ? n.anchor.y0 : n.anchor.y1 + 16;
        const y = freeSlot(want, probe.height, [...blocked, ...placed]);
        const note = stickyNote(n.text, { x: col.x, y, width: col.width, size: 24, pad: 16, penWidth: 9 });
        ids.push(...ed.addStrokes(note.strokes));
        placed.push([y, y + note.height]);
      }
      const ref = await api.putRmPage(doc, pageId, ed.scene() as Block);
      docState.notes[pageId] = [...(docState.notes[pageId] ?? []), ...placed];
      docState.seen[pageId] = [...(docState.seen[pageId] ?? []), ...ids.map(crdtKey)];
      docState.hash = ref.hash;
      save();
      return;
    } catch (err) {
      if ((err instanceof GenerationError || err instanceof HashNotFoundError) && attempt < 4) continue;
      throw err;
    }
  }
}

async function answerPage(doc: Entry, pageId: string, pageNo: number, triggers: Block[], writing: Block[]) {
  const dir = mkdtempSync(join(tmpdir(), "rm-ask-"));
  try {
    const pdfPath = join(dir, "doc.pdf");
    writeFileSync(pdfPath, await api.getPdf(doc));
    const { words, pointWidth } = await pdfWords(pdfPath, pageNo);

    const glyphs = triggers.filter((b) => b.type === "sceneGlyphItem");
    const marks = triggers.filter(isSendMark);
    const strokeHighlights = triggers.filter((b) => b.type === "sceneLineItem" && !isSendMark(b));
    const passageList = [
      ...passages(glyphs),
      ...strokeHighlights.map((s) => {
        const box = boxOf(s);
        const text = words
          .filter((w) => w.y1 > box.y0 - 10 && w.y0 < box.y1 + 10 && w.x1 > box.x0 && w.x0 < box.x1)
          .map((w) => w.text)
          .join(" ");
        return { text, box };
      }),
    ];
    const highlightBoxes = [
      ...glyphs.flatMap((g) =>
        g.item.value.rectangles.map((r: Block) => ({ x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h })),
      ),
      ...strokeHighlights.map(boxOf),
    ];
    const near = [...highlightBoxes, ...marks.map(boxOf)];
    const hl = near.length ? near.reduce(union) : { x0: -HALF, y0: 0, x1: HALF, y1: PAGE_H };

    const questions = clusterByY(writing, boxOf, 45)
      .filter((c) => c.box.x1 - c.box.x0 > 25 || c.box.y1 - c.box.y0 > 25)
      .filter((c) => c.box.y0 < hl.y1 + 220 && c.box.y1 > hl.y0 - 220)
      .map((c, i) => ({ id: `Q${i + 1}`, box: c.box, strokes: c.items }));

    let targets: { id: string; anchor: Box }[];
    let task: string;
    if (questions.length) {
      targets = questions.map((q) => ({ id: q.id, anchor: q.box }));
      task = [
        "The attached image shows the part of the page they're working on: the PDF, their highlights in green, and their handwriting in blue.",
        `Each handwritten question is boxed in red and labeled ${questions.map((q) => q.id).join(", ")}. Each one is about the highlighted passage next to it.`,
        `Answer each question. Return ONLY a JSON object mapping each label to its answer, like {${questions.map((q) => `"${q.id}": "..."`).join(", ")}}.`,
        "If a label isn't a question (e.g. a plain note), explain the highlighted passage next to it instead.",
      ].join("\n");
    } else {
      targets = passageList.map((p, i) => ({ id: `H${i + 1}`, anchor: p.box }));
      task = [
        "They wrote no question, so explain each highlighted passage in context:",
        ...passageList.map((p, i) => `H${i + 1}: "${p.text}"`),
        `Return ONLY a JSON object mapping each label to its explanation, like {${targets.map((t) => `"${t.id}": "..."`).join(", ")}}.`,
      ].join("\n");
    }

    const crop = [...questions.map((q) => q.box), hl].reduce(union);
    await pageImage(
      dir,
      pdfPath,
      pageNo,
      pointWidth,
      highlightBoxes,
      writing,
      questions.map((q) => ({ text: q.id, box: q.box })),
      crop,
    );

    await run("pdftotext", [pdfPath, join(dir, "full.txt")]);
    await run("pdftotext", ["-f", String(pageNo), "-l", String(pageNo), pdfPath, join(dir, "page.txt")]);
    const full = readFileSync(join(dir, "full.txt"), "utf8").slice(0, 300_000);
    const pageText = readFileSync(join(dir, "page.txt"), "utf8");
    const prompt = [
      `A reader is reading "${doc.visibleName}" on an e-ink tablet and asked about page ${pageNo}.`,
      `FULL DOCUMENT TEXT (including footnotes and references):\n"""\n${full}\n"""`,
      `TEXT OF PAGE ${pageNo}:\n"""\n${pageText}\n"""`,
      task,
      ...(process.env.TEST_QUESTION ? [`(The handwriting in Q1 reads: "${process.env.TEST_QUESTION}")`] : []),
      "How to answer:",
      "- Simple questions (what does this mean, explain, ELI5): answer directly from the document, using what the rest of the document says, not just this page. Don't use tools.",
      "- Questions about citations, sources, evidence, statistics, correlations, or whether a claim is true, and ANY question that names another paper/author or says check/verify/source: you MUST look it up before answering. Resolve the citation via the document's footnotes/references, then WebSearch for the actual source and WebFetch it (prefer arxiv.org abs/html pages; for LessWrong use the alignmentforum.org or greaterwrong.com mirror of the same post). Answer from what that source really says and name it as (Author Year). Never answer these from memory. If you couldn't open the source, say so in the answer.",
      "- Length: each answer goes in a small margin note. Default 1-2 plain sentences, max 35 words. For explanations or fact-checks you may use up to 3 sentences, max 60 words. Follow any style the reader asks for (e.g. like I'm 5). No markdown, no preamble, don't restate the question.",
      "- Be concrete and specific to this document; avoid vague restatements of the highlighted text.",
      "Finish with ONLY the JSON object described above.",
    ].join("\n\n");
    log(`p${pageNo}: ${targets.length} target(s) [${targets.map((t) => t.id).join(", ")}]`);
    const t0 = Date.now();
    const replies = await askClaude(dir, prompt);
    log(`claude took ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    const notes = targets.filter((t) => replies[t.id]).map((t) => ({ text: replies[t.id], anchor: t.anchor }));
    for (const n of notes) log(`  ${Math.round(n.anchor.y0)}: ${n.text}`);
    if (process.env.DRY) {
      writeFileSync(process.env.DRY, readFileSync(join(dir, "page.png")));
      return;
    }
    const answered = state.docs[doc.id];
    answered.answered = {
      ...(answered.answered ?? {}),
      [pageId]: [...(answered.answered?.[pageId] ?? []), ...highlightBoxes],
    };
    await writeNotes(doc.id, pageId, words, notes, [...questions.map((q) => q.box), ...marginText(words)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function processDoc(doc: Entry, commit: boolean) {
  if (!state.docs[doc.id]) state.docs[doc.id] = { hash: "", seen: {}, notes: {} };
  const docState = state.docs[doc.id];
  const ids = pageIds(await api.getContent(doc));
  const pages = (await api.getRmPages(doc)) as Map<string, Block>;
  const now = Date.now();
  const jobs: [string, number, Block[], Block[]][] = [];
  let pending = false;
  let sendNow = false;
  const pendingItems: string[] = [];
  for (const [pageId, page] of pages) {
    const seen = new Set(docState.seen[pageId] ?? []);
    const items = page.blocks.filter(
      (b: Block) => (b.type === "sceneLineItem" || b.type === "sceneGlyphItem") && b.item.value,
    );
    const fresh = items.filter((b: Block) => !seen.has(crdtKey(b.item.itemId)) && !isOurs(page, b));
    if (fresh.length && !firstRun) activity.set(doc.id, { at: now, pageId });
    for (const b of fresh)
      if (!firstSeen.has(`${pageId}/${crdtKey(b.item.itemId)}`))
        firstSeen.set(`${pageId}/${crdtKey(b.item.itemId)}`, now);
    const done = docState.answered?.[pageId] ?? [];
    const overlapsDone = (b: Block) => {
      const x = boxOf(b);
      return done.some((d) => x.x0 < d.x1 - 4 && x.x1 > d.x0 + 4 && x.y0 < d.y1 - 4 && x.y1 > d.y0 + 4);
    };
    const triggers = firstRun
      ? []
      : fresh.filter(
          (b: Block) =>
            (b.type === "sceneGlyphItem" || HIGHLIGHTER.includes(b.item.value.tool)) &&
            isGreen(b.item.value.color, b.item.value.colorRgba) &&
            !overlapsDone(b),
        );
    const sendMarks = firstRun ? [] : fresh.filter(isSendMark);
    if (!triggers.length && !sendMarks.length) {
      const stale = fresh.filter(
        (b: Block) => now - (firstSeen.get(`${pageId}/${crdtKey(b.item.itemId)}`) ?? now) > QUESTION_WINDOW_MS,
      );
      if (stale.length) docState.seen[pageId] = [...seen, ...stale.map((b: Block) => crdtKey(b.item.itemId))];
      if (firstRun) docState.seen[pageId] = items.map((b: Block) => crdtKey(b.item.itemId));
      continue;
    }
    pending = true;
    if (sendMarks.length) sendNow = true;
    for (const b of fresh) pendingItems.push(`${pageId}/${crdtKey(b.item.itemId)}`);
    if (!commit) continue;
    const writing = fresh.filter(
      (b: Block) => b.type === "sceneLineItem" && !NOT_WRITING.includes(b.item.value.tool) && !isSendMark(b),
    );
    jobs.push([pageId, ids.indexOf(pageId) + 1, [...triggers, ...sendMarks], writing]);
    docState.seen[pageId] = items.map((b: Block) => crdtKey(b.item.itemId));
  }
  if (!pending || commit) docState.hash = doc.hash;
  save();
  if (pending && !commit) {
    const key = pendingItems.sort().join(",");
    if (!sendNow && timers.has(doc.id) && pendingKeys.get(doc.id) === key) return;
    pendingKeys.set(doc.id, key);
    clearTimeout(timers.get(doc.id));
    timers.delete(doc.id);
    if (sendNow) {
      log(`"${doc.visibleName}": send mark, answering now`);
      return processDoc(doc, true);
    }
    log(`"${doc.visibleName}": new green highlight, answering in ${QUIET_MS / 1000}s unless you tick ✓ in green`);
    timers.set(
      doc.id,
      setTimeout(async () => {
        timers.delete(doc.id);
        const latest = (await api.listItems(true)).find((i) => i.id === doc.id);
        if (latest) await processDoc(latest, true).catch((e) => onError("process", e));
      }, QUIET_MS),
    );
  }
  for (const [pageId, pageNo, triggers, writing] of jobs) {
    try {
      await answerPage(doc, pageId, pageNo, triggers, writing);
    } catch (err) {
      log(`failed on "${doc.visibleName}" p${pageNo}:`, err instanceof Error ? err.message : err);
    }
  }
}

async function poke() {
  const now = Date.now();
  const items = await api.listItems(true);
  const docs = items.filter(
    (i): i is Extract<Entry, { type: "DocumentType" }> =>
      i.type === "DocumentType" && i.fileType === "pdf" && i.parent !== "trash" && inLane(i.visibleName),
  );
  const active = [...activity].filter(([, a]) => now - a.at < ACTIVE_MS).map(([id]) => id);
  if (!active.length && now - lastIdlePoke < IDLE_POKE_MS) return;
  if (!active.length) lastIdlePoke = now;
  const candidates = [...docs]
    .filter((d) => !active.includes(d.id))
    .sort((a, b) => Number(a.lastModified ?? 0) - Number(b.lastModified ?? 0));
  let target = pokeTarget && docs.find((d) => d.id === pokeTarget?.docId);
  if (target && active.includes(target.id) && candidates.length) target = undefined;
  let pageId = pokeTarget?.pageId;
  if (!target || !pageId) {
    pokeTarget = undefined;
    for (const d of [...candidates, ...docs.filter((x) => active.includes(x.id))]) {
      const drawn = [...((await api.getRmPages(d)) as Map<string, Block>).keys()][0];
      if (drawn) {
        pokeTarget = { docId: d.id, pageId: drawn };
        break;
      }
    }
    target = pokeTarget && docs.find((d) => d.id === pokeTarget?.docId);
    pageId = pokeTarget?.pageId;
  }
  if (!target || !pageId) return;
  const doc = target;
  const id = doc.id;
  {
    const page = (await api.getRmPage(doc, pageId)) as Block;
    if (!page) {
      pokeTarget = undefined;
      return;
    }
    const ed = new PageEditor(page, authorUuid);
    const dot = ed.addLine({
      tool: 17,
      color: 0,
      thicknessScale: 1,
      startingLength: 0,
      points: [
        { x: 0, y: 0, speed: 0, width: 1, direction: 0, pressure: 0 },
        { x: 1, y: 0, speed: 0, width: 1, direction: 0, pressure: 0 },
      ],
    });
    ed.deleteLines((b: Block) => crdtKey(b.item.itemId) === crdtKey(dot));
    const ref = await api.putRmPage(doc, pageId, ed.scene() as Block);
    const st = state.docs[id];
    if (st && st.hash === doc.hash) {
      st.hash = ref.hash;
      st.seen[pageId] = [...(st.seen[pageId] ?? []), crdtKey(dot)];
      save();
    }
  }
}

let poking = false;
setInterval(async () => {
  if (poking || scanning) return;
  poking = true;
  try {
    await withTimeout(poke(), 120_000, "poke");
  } catch (e) {
    if (isAuthError(e)) await onError("poke", e);
    else if (!(e instanceof GenerationError || e instanceof HashNotFoundError))
      log("poke error", (e as Error)?.message ?? e);
  } finally {
    poking = false;
  }
}, POKE_MS);

const withTimeout = <T,>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms)),
  ]);
let lastScanOk = Date.now();
setInterval(() => {
  if (Date.now() - lastScanOk > 15 * 60_000) {
    log("FATAL watchdog: no successful scan for 15 minutes, restarting");
    process.exit(1);
  }
}, 60_000);

let scanning: Promise<void> | null = null;
let again = false;
async function scan() {
  if (scanning) {
    again = true;
    return scanning;
  }
  scanning = withTimeout(
    (async () => {
      do {
        again = false;
        const items = await api.listItems(true);
        for (const doc of items) {
          if (
            doc.type !== "DocumentType" ||
            doc.fileType !== "pdf" ||
            doc.parent === "trash" ||
            !inLane(doc.visibleName)
          )
            continue;
          if (state.docs[doc.id]?.hash === doc.hash) continue;
          await processDoc(doc, false).catch((err) => onError(`scan "${doc.visibleName}"`, err));
        }
      } while (again);
      lastScanOk = Date.now();
    })(),
    180_000,
    "scan",
  ).finally(() => {
    scanning = null;
  });
  return scanning;
}

if (process.argv[2] === "test") {
  const doc = (await api.listItems(true)).find((i) => i.id === process.argv[3]) as Entry;
  const ids = pageIds(await api.getContent(doc));
  const pageNo = Number(process.argv[4]);
  const page = (await api.getRmPage(doc, ids[pageNo - 1])) as Block;
  const items = page.blocks.filter(
    (b: Block) => (b.type === "sceneLineItem" || b.type === "sceneGlyphItem") && b.item.value && !isOurs(page, b),
  );
  const triggers = items.filter(
    (b: Block) =>
      (b.type === "sceneGlyphItem" || HIGHLIGHTER.includes(b.item.value.tool)) &&
      isGreen(b.item.value.color, b.item.value.colorRgba),
  );
  const writing = items.filter(
    (b: Block) => b.type === "sceneLineItem" && !NOT_WRITING.includes(b.item.value.tool) && b.item.value.tool !== 13,
  );
  await answerPage(doc, ids[pageNo - 1], pageNo, triggers, writing);
  process.exit(0);
}
await scan();
log(`version ${VERSION} lane ${LANE}`);
log(firstRun ? "baseline recorded; watching for green highlights" : "watching for green highlights");
setInterval(() => scan().catch((e) => onError("poll", e)), 120_000);
for (;;) {
  try {
    for await (const { attributes } of api.listen()) {
      if (attributes.sourceDeviceID === api.deviceId) continue;
      await scan().catch((e) => onError("scan", e));
    }
  } catch (err) {
    if (isAuthError(err)) await onError("listen", err);
    else log("listen dropped:", err instanceof Error ? err.message : err);
  }
  await new Promise((r) => setTimeout(r, 5000));
}
