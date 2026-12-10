import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import puppeteer from "puppeteer-core";
import { crdtKey, type Entry, GenerationError, HashNotFoundError, remarkable } from "rmapi-js";
import { PageEditor } from "../app/lib/remarkable/editor";
import { stickyNote } from "../app/lib/remarkable/sticky";

const run = promisify(execFile);
const HOME = process.env.HOME as string;
const CFG = join(HOME, ".config/rmsend");
const STATE_FILE = join(CFG, "ask-state.json");
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PAGE_W = 1404;
const PAGE_H = 1872;
const HALF = PAGE_W / 2;

const cfg = (f: string) => readFileSync(join(CFG, f), "utf8").trim();
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

type Range = [number, number];
type State = { docs: Record<string, { hash: string; seen: Record<string, string[]>; notes: Record<string, Range[]> }> };
const state: State = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, "utf8")) : { docs: {} };
const firstRun = !existsSync(STATE_FILE);
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state));

const api = await remarkable(cfg("device-token"));
const authorUuid = cfg("author-uuid").toLowerCase();

// biome-ignore lint/suspicious/noExplicitAny: rm6 blocks
type Block = any;

function isGreen(color: number, rgba?: number) {
  if (rgba !== undefined && rgba !== 0) {
    const r = (rgba >> 16) & 0xff;
    const g = (rgba >> 8) & 0xff;
    const b = rgba & 0xff;
    if (r || g || b) return g > r + 30 && g > b + 10;
  }
  return color === 4 || color === 10;
}

function isOurs(page: { blocks: Block[] }, b: Block) {
  const authors: Map<number, string> = page.blocks.find((x: Block) => x.type === "authorIds")?.authors ?? new Map();
  return authors.get(b.item.itemId.authorId)?.toLowerCase() === authorUuid;
}

const pageIds = (content: Block): string[] =>
  content.pages ?? content.cPages?.pages?.filter((p: Block) => !p.deleted).map((p: Block) => p.id) ?? [];

async function strokesToPng(strokes: Block[], file: string) {
  const pts = strokes.flatMap((b) => b.item.value.points);
  const xs = pts.map((p: Block) => p.x);
  const ys = pts.map((p: Block) => p.y);
  const [x0, y0] = [Math.min(...xs) - 20, Math.min(...ys) - 20];
  const [w, h] = [Math.max(...xs) - x0 + 20, Math.max(...ys) - y0 + 20];
  const lines = strokes
    .map(
      (b) =>
        `<polyline fill="none" stroke="#000" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" points="${b.item.value.points.map((p: Block) => `${(p.x - x0).toFixed(1)},${(p.y - y0).toFixed(1)}`).join(" ")}"/>`,
    )
    .join("");
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: Math.ceil(w), height: Math.ceil(h) });
    await page.setContent(
      `<body style="margin:0;background:#fff"><svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${lines}</svg></body>`,
    );
    await page.screenshot({ path: file as `${string}.png` });
  } finally {
    await browser.close();
  }
}

type Word = { x0: number; y0: number; x1: number; y1: number; text: string };

async function pdfPageInfo(pdfPath: string, pageNo: number) {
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
  return { words };
}

async function askClaude(dir: string, prompt: string) {
  const { stdout } = await run(
    CLAUDE,
    ["-p", "--model", "sonnet", "--allowedTools", "Read", "--output-format", "text", prompt],
    { cwd: dir, timeout: 180_000, maxBuffer: 1 << 20, env: { ...process.env, ANTHROPIC_API_KEY: "" } },
  );
  return stdout.trim().replace(/\*\*|__|`/g, "");
}

function placeNote(words: Word[], anchorY: number, taken: Range[], text: string) {
  const textRight = words.length ? Math.max(...words.filter((w) => w.x1 < HALF - 5).map((w) => w.x1)) : HALF - 360;
  const marginX = textRight + 22;
  const marginW = HALF - 14 - marginX;
  let x: number;
  let width: number;
  let size: number;
  if (marginW >= 230) {
    x = marginX;
    width = marginW;
    size = 24;
  } else {
    x = -HALF + 60;
    width = PAGE_W - 120;
    size = 26;
  }
  const probe = stickyNote(text, { x, y: 0, width, size, pad: 16, penWidth: 9 });
  let y = Math.max(12, Math.min(anchorY - 10, PAGE_H - probe.height - 12));
  if (marginW < 230) {
    const bottom = words.length ? Math.max(...words.map((w) => w.y1)) : 0;
    y = Math.min(Math.max(bottom + 16, anchorY + 30), PAGE_H - probe.height - 12);
  }
  for (const [a, b] of [...taken].sort((p, q) => p[0] - q[0])) if (y < b + 12 && y + probe.height > a - 12) y = b + 12;
  y = Math.min(y, PAGE_H - probe.height - 12);
  return { ...stickyNote(text, { x, y, width, size, pad: 16, penWidth: 9 }), y };
}

async function answer(doc: Entry, pageId: string, pageNo: number, trigger: Block, handwriting: Block[]) {
  const dir = mkdtempSync(join(tmpdir(), "rm-ask-"));
  try {
    const pdfPath = join(dir, "doc.pdf");
    writeFileSync(pdfPath, await api.getPdf(doc));
    await run("pdftotext", ["-layout", pdfPath, join(dir, "document.txt")]);
    const { words } = await pdfPageInfo(pdfPath, pageNo);
    let highlighted = "";
    let anchorY = 0;
    if (trigger.type === "sceneGlyphItem") {
      highlighted = trigger.item.value.text;
      anchorY = Math.min(...trigger.item.value.rectangles.map((r: Block) => r.y));
    } else {
      const ps = trigger.item.value.points;
      const [ty0, ty1] = [Math.min(...ps.map((p: Block) => p.y)), Math.max(...ps.map((p: Block) => p.y))];
      const [tx0, tx1] = [Math.min(...ps.map((p: Block) => p.x)), Math.max(...ps.map((p: Block) => p.x))];
      highlighted = words
        .filter((w) => w.y1 > ty0 - 10 && w.y0 < ty1 + 10 && w.x1 > tx0 && w.x0 < tx1)
        .map((w) => w.text)
        .join(" ");
      anchorY = ty0;
    }
    const groups = new Map<string, Block[]>();
    for (const b of handwriting) groups.set(crdtKey(b.parentId), [...(groups.get(crdtKey(b.parentId)) ?? []), b]);
    const images: string[] = [];
    for (const strokes of groups.values()) {
      const file = join(dir, `question-${images.length + 1}.png`);
      await strokesToPng(strokes, file);
      images.push(file);
    }
    const prompt = [
      `A reader is reading "${doc.visibleName}" on an e-ink tablet. The full text is in ./document.txt (read the parts you need).`,
      `On page ${pageNo} they highlighted: "${highlighted}".`,
      images.length
        ? `They handwrote a question near it; read ${images.map((f) => `./${f.split("/").pop()}`).join(", ")}. Answer that question.`
        : "They wrote no question: explain what the highlighted passage means in context.",
      "Reply with ONLY the answer as plain text: no markdown, no preamble, at most 2 short sentences and 35 words. It will be drawn in a tiny margin note.",
    ].join("\n");
    log(`asking about "${highlighted.slice(0, 60)}" with ${images.length} handwriting image(s)`);
    const reply = await askClaude(dir, prompt);
    log(`answer: ${reply}`);
    await writeNote(doc.id, pageId, words, anchorY, reply);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function writeNote(docId: string, pageId: string, words: Word[], anchorY: number, text: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const doc = (await api.listItems(true)).find((i) => i.id === docId);
      if (!doc) return;
      const page = (await api.getRmPage(doc, pageId)) as Block;
      if (!page) return;
      const ed = new PageEditor(page, authorUuid);
      const docState = state.docs[docId];
      const taken = docState.notes[pageId] ?? [];
      const note = placeNote(words, anchorY, taken, text);
      const ids = ed.addStrokes(note.strokes);
      const ref = await api.putRmPage(doc, pageId, ed.scene() as Block);
      docState.notes[pageId] = [...taken, [note.y, note.y + note.height]];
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

async function processDoc(doc: Entry) {
  if (!state.docs[doc.id]) state.docs[doc.id] = { hash: "", seen: {}, notes: {} };
  const docState = state.docs[doc.id];
  const content = await api.getContent(doc);
  const ids = pageIds(content);
  const pages = await api.getRmPages(doc);
  const jobs: [string, number, Block, Block[]][] = [];
  for (const [pageId, page] of pages as Map<string, Block>) {
    const seen = new Set(docState.seen[pageId] ?? []);
    const items = page.blocks.filter(
      (b: Block) => (b.type === "sceneLineItem" || b.type === "sceneGlyphItem") && b.item.value,
    );
    const fresh = items.filter((b: Block) => !seen.has(crdtKey(b.item.itemId)) && !isOurs(page, b));
    docState.seen[pageId] = items.map((b: Block) => crdtKey(b.item.itemId));
    if (firstRun) continue;
    const triggers = fresh.filter((b: Block) =>
      b.type === "sceneGlyphItem"
        ? isGreen(b.item.value.color, b.item.value.colorRgba)
        : [5, 18].includes(b.item.value.tool) && isGreen(b.item.value.color, b.item.value.colorRgba),
    );
    for (const b of fresh.filter((b: Block) => b.type === "sceneGlyphItem" || [5, 18].includes(b.item.value.tool)))
      log(
        `new highlight p${ids.indexOf(pageId) + 1}: ${b.type} color=${b.item.value.color} rgba=${b.item.value.colorRgba?.toString(16)} ${b.item.value.text ? `"${b.item.value.text.slice(0, 40)}"` : ""}`,
      );
    if (!triggers.length) continue;
    const handwriting = fresh.filter(
      (b: Block) => b.type === "sceneLineItem" && ![5, 18, 6, 8, 23].includes(b.item.value.tool),
    );
    triggers.forEach((t: Block, i: number) => {
      jobs.push([pageId, ids.indexOf(pageId) + 1, t, i === 0 ? handwriting : []]);
    });
  }
  docState.hash = doc.hash;
  save();
  for (const [pageId, pageNo, trigger, handwriting] of jobs) {
    try {
      await answer(doc, pageId, pageNo, trigger, handwriting);
    } catch (err) {
      log(`failed on "${doc.visibleName}" p${pageNo}:`, err instanceof Error ? err.message : err);
    }
  }
}

let scanning: Promise<void> | null = null;
let again = false;
async function scan() {
  if (scanning) {
    again = true;
    return scanning;
  }
  scanning = (async () => {
    do {
      again = false;
      const items = await api.listItems(true);
      for (const doc of items) {
        if (doc.type !== "DocumentType" || doc.fileType !== "pdf" || doc.parent === "trash") continue;
        if (state.docs[doc.id]?.hash === doc.hash) continue;
        await processDoc(doc).catch((err) => log(`scan error on "${doc.visibleName}":`, err?.message ?? err));
      }
    } while (again);
  })().finally(() => {
    scanning = null;
  });
  return scanning;
}

await scan();
if (firstRun) log("baseline recorded; watching for green highlights");
setInterval(() => scan().catch((e) => log("poll error", e?.message ?? e)), 120_000);
for (;;) {
  try {
    for await (const { attributes } of api.listen()) {
      if (attributes.sourceDeviceID === api.deviceId) continue;
      await scan().catch((e) => log("scan error", e?.message ?? e));
    }
  } catch (err) {
    log("listen dropped:", err instanceof Error ? err.message : err);
  }
  await new Promise((r) => setTimeout(r, 5000));
}
