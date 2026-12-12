import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Resvg } from "@resvg/resvg-js";
import { crdtKey, type Entry, GenerationError, HashNotFoundError, remarkable } from "rmapi-js";
import {
  type Block,
  type Box,
  boxOf,
  type Column,
  findQuestions,
  freeSlot,
  HALF,
  highlightBoxes,
  inMargin,
  isCite,
  isHighlight,
  isSendMark,
  isThrottle,
  isWriting,
  marginText,
  nextBackoff,
  noteColumn,
  PAGE_H,
  PAGE_W,
  parseBboxHtml,
  passages,
  type Range,
  reasonOf,
  union,
  visibleItems,
  type Word,
} from "../app/lib/remarkable/detect";
import { PageEditor } from "../app/lib/remarkable/editor";
import { stickyNote } from "../app/lib/remarkable/sticky";

const run = promisify(execFile);
const HOME = process.env.HOME as string;
const CFG = process.env.RM_CONFIG_DIR ?? join(HOME, ".config/rmsend");
const STATE_FILE = process.env.RM_STATE_FILE ?? join(CFG, "ask-state.json");
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";
const QUIET_MS = Number(process.env.QUIET_MS ?? 60_000);
const QUESTION_WINDOW_MS = 20 * 60_000;

const cfg = (f: string, env: string) => process.env[env]?.trim() || readFileSync(join(CFG, f), "utf8").trim();
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

type Ack = Column & { ids: string[]; range: Range };
type DocState = {
  hash: string;
  seen: Record<string, string[]>;
  notes: Record<string, Range[]>;
  answered?: Record<string, Box[]>;
  acks?: Record<string, Ack>;
};
type Retry = { attempts: number; nextAt: number; error: string };
type Cite = {
  docId: string;
  pageId: string;
  pageNo: number;
  keys: string[];
  text: string;
  box: Box;
  dueAt: number;
  attempts: number;
  error?: string;
};
type State = {
  docs: Record<string, DocState>;
  retries?: Record<string, Retry>;
  parked?: Record<string, string>;
  cites?: Record<string, Cite>;
  cited?: Record<string, string[]>;
  citeBaseline?: { done: boolean; docs: string[] };
};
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
    [
      "remarkable-ask.mts",
      "../app/lib/remarkable/editor.ts",
      "../app/lib/remarkable/sticky.ts",
      "../app/lib/remarkable/detect.ts",
    ]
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
const status = {
  startedAt: Date.now(),
  lastCloudOk: 0,
  lastClaudeOk: 0,
  lastClaudeError: "",
  lastAnswerAt: 0,
  throttledUntil: 0,
};
let throttleMs = 0;
const throttled = () => Date.now() < status.throttledUntil;
function noteThrottle(where: string) {
  throttleMs = nextBackoff(throttleMs);
  status.throttledUntil = Date.now() + throttleMs;
  log(`reMarkable is throttling us (${where}); pausing cloud calls for ${throttleMs / 1000}s`);
}
function cloudOk() {
  status.lastCloudOk = Date.now();
  if (!throttled()) throttleMs = 0;
}
async function onError(where: string, e: unknown) {
  if (isThrottle(e)) noteThrottle(where);
  else if (isAuthError(e))
    await renewSession(`${where} auth error`).catch((err) => log("renew failed", err?.message ?? err));
  else log(`${where} error`, (e as Error)?.message ?? e);
}
setInterval(() => {
  if (Date.now() - apiAt > 3 * 60 * 60_000)
    renewSession("scheduled").catch((err) => log("renew failed", err?.message ?? err));
}, 10 * 60_000);
const authorUuid = cfg("author-uuid", "REMARKABLE_AUTHOR_UUID").toLowerCase();
const sendToken = cfg("token", "REMARKABLE_SEND_TOKEN");

const firstSeen = new Map<string, number>();
const inflight = new Set<string>();
const BACKOFF_MIN = [1, 2, 5, 15, 30, 60];
const POKE_MS = Number(process.env.POKE_MS ?? 10_000);
const ACTIVE_MS = 30 * 60_000;
const IDLE_POKE_MS = 60_000;
let lastIdlePoke = 0;
const activity = new Map<string, { at: number; pageId?: string }>();
let pokeTarget: { docId: string; pageId: string } | undefined;
const timers = new Map<string, NodeJS.Timeout>();
const pendingKeys = new Map<string, string>();

function isOurs(page: { blocks: Block[] }, b: Block) {
  const authors: Map<number, string> = page.blocks.find((x: Block) => x.type === "authorIds")?.authors ?? new Map();
  return authors.get(b.item.itemId.authorId)?.toLowerCase() === authorUuid;
}

const pageIds = (content: Block): string[] =>
  content.pages ?? content.cPages?.pages?.filter((p: Block) => !p.deleted).map((p: Block) => p.id) ?? [];

async function pdfWords(pdfPath: string, pageNo: number) {
  const out = join(pdfPath, `../bbox-${pageNo}.html`);
  await run("pdftotext", ["-f", String(pageNo), "-l", String(pageNo), "-bbox", pdfPath, out]);
  return parseBboxHtml(readFileSync(out, "utf8"));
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

async function askClaude(dir: string, prompt: string, { image = true, timeout = 240_000 } = {}) {
  const message = {
    type: "user",
    message: {
      role: "user",
      content: [
        ...(image
          ? [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: readFileSync(join(dir, "page.png")).toString("base64"),
                },
              },
            ]
          : []),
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
    { cwd: dir, timeout, maxBuffer: 16 << 20, env: { ...process.env, ANTHROPIC_API_KEY: "" } },
  );
  const out: string[] = [];
  const errOut: string[] = [];
  child.stdout?.on("data", (d) => out.push(String(d)));
  child.stderr?.on("data", (d) => errOut.push(String(d)));
  child.stdin?.on("error", () => {});
  child.stdin?.end(`${JSON.stringify(message)}\n`);
  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`claude exited ${code}: ${errOut.join("").slice(-300)}`)),
    );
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

const NOTE = { size: 24, pad: 16, penWidth: 9 };

async function editNotes(
  docId: string,
  pageId: string,
  col: Column,
  notes: { text: string; anchor: Box }[],
  avoid: Box[],
  opts: { remove?: string[]; at?: number } = {},
) {
  for (let attempt = 0; ; attempt++) {
    try {
      const doc = (await api.listItems(true)).find((i) => i.id === docId);
      if (!doc) return [];
      const page = (await api.getRmPage(doc, pageId)) as Block;
      if (!page) return [];
      const ed = new PageEditor(page, authorUuid);
      const docState = state.docs[docId];
      const remove = new Set(opts.remove ?? []);
      if (remove.size) ed.deleteLines((b: Block) => remove.has(crdtKey(b.item.itemId)));
      const ack = docState.acks?.[pageId];
      const kept = (docState.notes[pageId] ?? []).filter(
        (r) => !(ack && remove.has(ack.ids[0]) && r[0] === ack.range[0] && r[1] === ack.range[1]),
      );
      const blocked: Range[] = [
        ...kept,
        ...avoid.filter((b) => b.x1 > col.x && b.x0 < col.x + col.width).map((b) => [b.y0, b.y1] as Range),
      ];
      const groups: { ids: string[]; range: Range }[] = [];
      for (const n of [...notes].sort((a, b) => a.anchor.y0 - b.anchor.y0)) {
        const probe = stickyNote(n.text, { x: col.x, y: 0, width: col.width, ...NOTE });
        const want = opts.at ?? (col.inMargin ? n.anchor.y0 : n.anchor.y1 + 16);
        const y = freeSlot(want, probe.height, [...blocked, ...groups.map((g) => g.range)]);
        const note = stickyNote(n.text, { x: col.x, y, width: col.width, ...NOTE });
        groups.push({ ids: ed.addStrokes(note.strokes).map(crdtKey), range: [y, y + note.height] });
      }
      const ref = await api.putRmPage(doc, pageId, ed.scene() as Block);
      docState.notes[pageId] = [...kept, ...groups.map((g) => g.range)];
      docState.seen[pageId] = [...(docState.seen[pageId] ?? []), ...groups.flatMap((g) => g.ids)];
      if (docState.hash === doc.hash) docState.hash = ref.hash;
      save();
      return groups;
    } catch (err) {
      if ((err instanceof GenerationError || err instanceof HashNotFoundError || isThrottle(err)) && attempt < 6) {
        await new Promise((r) => setTimeout(r, (isThrottle(err) ? 10_000 : 1000) * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

async function setAck(docId: string, pageId: string, col: Column, text: string, anchor: Box, avoid: Box[]) {
  const docState = state.docs[docId];
  const prev = docState.acks?.[pageId];
  const groups = await editNotes(docId, pageId, col, [{ text, anchor }], avoid, {
    remove: prev?.ids,
    at: prev?.range[0],
  });
  if (!groups.length) return;
  docState.acks = {
    ...(docState.acks ?? {}),
    [pageId]: { ids: groups[0].ids, range: groups[0].range, x: col.x, width: col.width, inMargin: col.inMargin },
  };
  save();
}

async function answerPage(doc: Entry, pageId: string, pageNo: number, triggers: Block[], writing: Block[]) {
  state.docs[doc.id] ??= { hash: "", seen: {}, notes: {} };
  const dir = mkdtempSync(join(tmpdir(), "rm-ask-"));
  try {
    const pdfPath = join(dir, "doc.pdf");
    writeFileSync(pdfPath, await api.getPdf(doc));
    const { words, pointWidth } = await pdfWords(pdfPath, pageNo);

    const glyphs = triggers.filter((b) => b.type === "sceneGlyphItem");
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
    const hlBoxes = highlightBoxes(triggers);
    const { questions, hl } = findQuestions(triggers, writing);

    if (!questions.length) {
      log(`p${pageNo}: no handwritten question in the margin, nothing to answer`);
      return;
    }
    const targets = questions.map((q) => ({ id: q.id, anchor: q.box }));
    const task = [
      "The attached image shows the part of the page they're working on: the PDF, their highlights in green, and their handwriting in blue.",
      `Each handwritten question is boxed in red and labeled ${questions.map((q) => q.id).join(", ")}. Each one is about the highlighted passage next to it (if there is one) or the text beside it.`,
      `Answer each question. Return ONLY a JSON object mapping each label to its answer, like {${questions.map((q) => `"${q.id}": "..."`).join(", ")}}.`,
      "If a label isn't a question (e.g. a plain note), explain the highlighted passage next to it instead.",
      ...(passageList.length
        ? ["Highlighted text near the questions:", ...passageList.map((p) => `- "${p.text}"`)]
        : []),
    ].join("\n");
    log(`p${pageNo}: ${targets.length} target(s) [${targets.map((t) => t.id).join(", ")}]`);
    if (!targets.length) return;

    const col = noteColumn(words);
    const avoid = [...questions.map((q) => q.box), ...marginText(words)];
    if (!process.env.DRY)
      await setAck(doc.id, pageId, col, "Claude is thinking...", targets[0].anchor, avoid).catch((e) =>
        log("ack failed", (e as Error)?.message ?? e),
      );

    const crop = [...questions.map((q) => q.box), hl].reduce(union);
    await pageImage(
      dir,
      pdfPath,
      pageNo,
      pointWidth,
      hlBoxes,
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
    const t0 = Date.now();
    const replies = await askClaude(dir, prompt);
    log(`claude took ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    status.lastClaudeOk = Date.now();
    const notes = targets.filter((t) => replies[t.id]).map((t) => ({ text: replies[t.id], anchor: t.anchor }));
    if (!notes.length)
      throw new Error(`Claude's JSON had none of the labels: ${JSON.stringify(replies).slice(0, 200)}`);
    for (const n of notes) log(`  ${Math.round(n.anchor.y0)}: ${n.text}`);
    if (process.env.DRY) {
      writeFileSync(process.env.DRY, readFileSync(join(dir, "page.png")));
      return;
    }
    const docState = state.docs[doc.id];
    await editNotes(doc.id, pageId, col, notes, avoid, { remove: docState.acks?.[pageId]?.ids });
    if (docState.acks) delete docState.acks[pageId];
    docState.answered = {
      ...(docState.answered ?? {}),
      [pageId]: [...(docState.answered?.[pageId] ?? []), ...hlBoxes],
    };
    status.lastAnswerAt = Date.now();
    save();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const wordCache = new Map<string, Word[]>();
async function wordsOf(doc: Entry, pageNo: number) {
  const key = `${doc.id}/${pageNo}`;
  const hit = wordCache.get(key);
  if (hit) return hit;
  const dir = mkdtempSync(join(tmpdir(), "rm-words-"));
  try {
    writeFileSync(join(dir, "doc.pdf"), await api.getPdf(doc));
    const { words } = await pdfWords(join(dir, "doc.pdf"), pageNo);
    if (wordCache.size > 200) wordCache.clear();
    wordCache.set(key, words);
    return words;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Job = { pageId: string; pageNo: number; triggers: Block[]; writing: Block[]; keys: string[] };

async function processDoc(doc: Entry, commit: boolean) {
  if (commit && inflight.has(doc.id)) return;
  if (!state.docs[doc.id]) state.docs[doc.id] = { hash: "", seen: {}, notes: {} };
  const docState = state.docs[doc.id];
  const ids = pageIds(await api.getContent(doc));
  const pages = (await api.getRmPages(doc)) as Map<string, Block>;
  cloudOk();
  const now = Date.now();
  const jobs: Job[] = [];
  let pending = false;
  let sendNow = false;
  const pendingItems: string[] = [];
  for (const [pageId, page] of pages) {
    const seen = new Set(docState.seen[pageId] ?? []);
    const items = visibleItems(page);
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
    if (!firstRun && state.citeBaseline?.done) await queueCites(doc, pageId, ids.indexOf(pageId) + 1, fresh);
    const sendMarks = firstRun ? [] : fresh.filter(isSendMark);
    const freshWriting = firstRun ? [] : fresh.filter(isWriting);
    const words = freshWriting.length ? await wordsOf(doc, ids.indexOf(pageId) + 1) : [];
    const writing = freshWriting.filter((b: Block) => inMargin(boxOf(b), words));
    if (!writing.length) {
      const stale = fresh.filter(
        (b: Block) => now - (firstSeen.get(`${pageId}/${crdtKey(b.item.itemId)}`) ?? now) > QUESTION_WINDOW_MS,
      );
      if (stale.length) docState.seen[pageId] = [...seen, ...stale.map((b: Block) => crdtKey(b.item.itemId))];
      if (firstRun) docState.seen[pageId] = items.map((b: Block) => crdtKey(b.item.itemId));
      continue;
    }
    const wb = writing.map(boxOf).reduce(union);
    const triggers = items.filter((b: Block) => {
      if (isOurs(page, b) || !isHighlight(b) || overlapsDone(b)) return false;
      const x = boxOf(b);
      return x.y1 > wb.y0 - 250 && x.y0 < wb.y1 + 250;
    });
    pending = true;
    if (sendMarks.length) sendNow = true;
    for (const b of fresh) pendingItems.push(`${pageId}/${crdtKey(b.item.itemId)}`);
    if (!commit) continue;
    jobs.push({
      pageId,
      pageNo: ids.indexOf(pageId) + 1,
      triggers: [...triggers, ...sendMarks],
      writing,
      keys: items.map((b: Block) => crdtKey(b.item.itemId)),
    });
  }
  if (!pending || commit) docState.hash = doc.hash;
  save();
  if (pending && !commit) {
    const key = pendingItems.sort().join(",");
    const unchanged = pendingKeys.get(doc.id) === key;
    if (state.retries?.[doc.id] && unchanged) return;
    if (state.parked?.[doc.id] && !sendNow) return;
    if (!sendNow && timers.has(doc.id) && unchanged) return;
    pendingKeys.set(doc.id, key);
    clearTimeout(timers.get(doc.id));
    timers.delete(doc.id);
    if (sendNow) {
      if (state.parked) delete state.parked[doc.id];
      log(`"${doc.visibleName}": send mark, answering now`);
      return processDoc(doc, true);
    }
    log(`"${doc.visibleName}": new note in the margin, answering in ${QUIET_MS / 1000}s unless you tick ✓ in green`);
    timers.set(
      doc.id,
      setTimeout(async () => {
        timers.delete(doc.id);
        try {
          const latest = (await api.listItems(true)).find((i) => i.id === doc.id);
          if (latest) await processDoc(latest, true);
        } catch (e) {
          await onError("process", e);
        }
      }, QUIET_MS),
    );
    return;
  }
  if (!commit || !jobs.length) return;
  inflight.add(doc.id);
  state.retries ??= {};
  const before = state.retries[doc.id];
  state.retries[doc.id] = {
    attempts: before?.attempts ?? 0,
    nextAt: Date.now() + 5 * 60_000,
    error: before?.error ?? "interrupted before finishing",
  };
  save();
  const failures: { job: Job; err: unknown }[] = [];
  try {
    for (const job of jobs) {
      try {
        await answerPage(doc, job.pageId, job.pageNo, job.triggers, job.writing);
        docState.seen[job.pageId] = [...new Set([...(docState.seen[job.pageId] ?? []), ...job.keys])];
        save();
      } catch (err) {
        log(`failed on "${doc.visibleName}" p${job.pageNo}:`, (err as Error)?.message ?? err);
        failures.push({ job, err });
      }
    }
  } finally {
    inflight.delete(doc.id);
  }
  if (!failures.length) {
    delete state.retries[doc.id];
    save();
    return;
  }
  const attempts = (before?.attempts ?? 0) + 1;
  const reason = reasonOf(failures[0].err);
  const giveUp = attempts > BACKOFF_MIN.length;
  if (giveUp) {
    delete state.retries[doc.id];
    state.parked ??= {};
    state.parked[doc.id] = reason;
    log(`GAVE UP on "${doc.visibleName}" after ${attempts - 1} retries: ${reason}`);
  } else {
    const wait = BACKOFF_MIN[attempts - 1];
    state.retries[doc.id] = { attempts, nextAt: Date.now() + wait * 60_000, error: reason };
    log(`will retry "${doc.visibleName}" in ${wait} min (${reason})`);
  }
  save();
  for (const { job } of failures) {
    const ack = docState.acks?.[job.pageId];
    if (!ack) continue;
    const text = giveUp
      ? `(!) Claude couldn't answer: ${reason}. Tick a green check to try again.`
      : `(!) Claude couldn't answer yet: ${reason}. Retrying in ${BACKOFF_MIN[attempts - 1]} min.`;
    await setAck(doc.id, job.pageId, ack, text, { x0: 0, y0: ack.range[0], x1: 0, y1: ack.range[0] }, []).catch((e) =>
      log("failure note failed", (e as Error)?.message ?? e),
    );
  }
}

const CITE_QUIET_MS = Number(process.env.CITE_QUIET_MS ?? 60_000);
const CITE_BACKOFF_MIN = [2, 10, 30, 60];
const SEND_ENDPOINT = process.env.RMSEND_ENDPOINT ?? "https://mateofowler.com/api/remarkable";

async function queueCites(doc: Entry, pageId: string, pageNo: number, fresh: Block[]) {
  const done = new Set(state.cited?.[doc.id] ?? []);
  const pinks = fresh.filter((b) => isCite(b) && !done.has(crdtKey(b.item.itemId)));
  if (!pinks.length) return;
  const needWords = pinks.some((b) => b.type !== "sceneGlyphItem");
  const words = needWords ? await wordsOf(doc, pageNo) : [];
  const textOf = (b: Block) => {
    if (b.type === "sceneGlyphItem") return String(b.item.value.text ?? "");
    const x = boxOf(b);
    return words
      .filter((w) => w.y1 > x.y0 - 10 && w.y0 < x.y1 + 10 && w.x1 > x.x0 && w.x0 < x.x1)
      .map((w) => w.text)
      .join(" ");
  };
  state.cites ??= {};
  state.cited ??= {};
  const now = Date.now();
  for (const b of pinks.sort((a, c) => boxOf(a).y0 - boxOf(c).y0)) {
    const key = crdtKey(b.item.itemId);
    const box = boxOf(b);
    const near = Object.entries(state.cites).find(
      ([id, c]) =>
        c.docId === doc.id &&
        c.pageId === pageId &&
        !citing.has(id) &&
        c.attempts === 0 &&
        box.y0 < c.box.y1 + 60 &&
        box.y1 > c.box.y0 - 60,
    );
    if (near) {
      const c = near[1];
      c.keys.push(key);
      c.text = `${c.text} ${textOf(b)}`.trim();
      c.box = union(c.box, box);
      c.dueAt = now + CITE_QUIET_MS;
    } else {
      state.cites[`${doc.id}/${pageId}/${key}`] = {
        docId: doc.id,
        pageId,
        pageNo,
        keys: [key],
        text: textOf(b),
        box,
        dueAt: now + CITE_QUIET_MS,
        attempts: 0,
      };
    }
    state.cited[doc.id] = [...(state.cited[doc.id] ?? []), key];
  }
  save();
  log(`"${doc.visibleName}" p${pageNo}: pink citation highlight, fetching it in ${CITE_QUIET_MS / 1000}s`);
}

async function citeBaseline() {
  state.citeBaseline ??= { done: false, docs: [] };
  if (state.citeBaseline.done) return;
  const recent = Date.now() - 6 * 60 * 60_000;
  const items = await api.listItems(true);
  const docs = items.filter(
    (i) => i.type === "DocumentType" && i.fileType === "pdf" && i.parent !== "trash" && inLane(i.visibleName),
  );
  for (const doc of docs) {
    if (state.citeBaseline.docs.includes(doc.id)) continue;
    if (Number(doc.lastModified ?? 0) > recent) {
      if (state.docs[doc.id]) state.docs[doc.id].hash = "";
    } else {
      for (;;) {
        try {
          await new Promise((r) => setTimeout(r, 1500));
          const pages = (await api.getRmPages(doc)) as Map<string, Block>;
          const keys = [...pages.values()].flatMap((p) =>
            visibleItems(p)
              .filter(isCite)
              .map((b: Block) => crdtKey(b.item.itemId)),
          );
          if (keys.length) {
            state.cited ??= {};
            state.cited[doc.id] = [...(state.cited[doc.id] ?? []), ...keys];
          }
          break;
        } catch (e) {
          if (!isThrottle(e)) throw e;
          noteThrottle("cite baseline");
          await new Promise((r) => setTimeout(r, 60_000));
        }
      }
    }
    state.citeBaseline.docs.push(doc.id);
    save();
  }
  state.citeBaseline = { done: true, docs: [] };
  save();
  log("pink citation baseline recorded");
  await scan();
}

const citing = new Set<string>();
async function resolveCite(id: string, c: Cite) {
  const doc = (await api.listItems(true)).find((i) => i.id === c.docId);
  if (!doc || doc.parent === "trash") {
    delete state.cites?.[id];
    save();
    return;
  }
  log(`fetching pink citation on "${doc.visibleName}" p${c.pageNo}: "${c.text}"`);
  const dir = mkdtempSync(join(tmpdir(), "rm-cite-"));
  let note: string;
  try {
    const pdfPath = join(dir, "doc.pdf");
    writeFileSync(pdfPath, await api.getPdf(doc));
    await run("pdftotext", [pdfPath, join(dir, "full.txt")]);
    await run("pdftotext", ["-f", String(c.pageNo), "-l", String(c.pageNo), pdfPath, join(dir, "page.txt")]);
    const full = readFileSync(join(dir, "full.txt"), "utf8").slice(0, 300_000);
    const pageText = readFileSync(join(dir, "page.txt"), "utf8");
    const prompt = [
      `A reader is reading "${doc.visibleName}" on an e-ink tablet. On page ${c.pageNo} they highlighted this in pink, which means "get me the work this cites": "${c.text}"`,
      `FULL DOCUMENT TEXT (including footnotes and references):\n"""\n${full}\n"""`,
      `TEXT OF PAGE ${c.pageNo}:\n"""\n${pageText}\n"""`,
      "1. Work out exactly which work the highlight cites. It may be a citation marker like [12] or (Smith et al., 2023), a footnote number, a reference-list entry, or a title mentioned in the text. Resolve it through the document's references or footnotes.",
      "2. Find the best link to read that work in full. Use WebSearch and check the link with WebFetch. Prefer, in order: the arxiv.org/abs page; the LessWrong / Alignment Forum post; an open full-text page or PDF (author site, OpenReview, ACL Anthology, PMC); the publisher or DOI page. Never return a search-results page.",
      'Finish with ONLY a JSON object: {"title": "<the work\'s title>", "url": "<link>"}. If you can\'t identify or find it, return {"error": "<under 15 words why>"}.',
    ].join("\n\n");
    const t0 = Date.now();
    const reply = await askClaude(dir, prompt, { image: false, timeout: 600_000 });
    log(`claude took ${((Date.now() - t0) / 1000).toFixed(1)}s: ${JSON.stringify(reply)}`);
    status.lastClaudeOk = Date.now();
    if (reply.url && /^https?:\/\//.test(reply.url)) {
      const res = await fetch(SEND_ENDPOINT, {
        method: "POST",
        headers: { authorization: `Bearer ${sendToken}`, "content-type": "application/json" },
        body: JSON.stringify({ url: reply.url }),
        signal: AbortSignal.timeout(240_000),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, string | boolean>;
      if (body.duplicate) note = `Already on your tablet: ${body.title} (in ${body.folder})`;
      else if (body.ok) note = `Sent to your tablet: ${body.title}${body.folder ? ` (in ${body.folder})` : ""}`;
      else throw new Error(`send failed: ${String(body.error ?? res.status).slice(0, 80)}`);
      log(`  ${note}`);
    } else {
      note = `(!) Couldn't find this citation: ${reply.error ?? "no link found"}`;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const words = await wordsOf(doc, c.pageNo);
  await editNotes(doc.id, c.pageId, noteColumn(words), [{ text: note, anchor: c.box }], marginText(words));
  delete state.cites?.[id];
  save();
}

async function citeDue() {
  if (citing.size || throttled()) return;
  const due = Object.entries(state.cites ?? {}).find(([, c]) => c.dueAt <= Date.now());
  if (!due) return;
  const [id, c] = due;
  citing.add(id);
  try {
    await resolveCite(id, c);
  } catch (e) {
    const reason = reasonOf(e);
    c.attempts++;
    c.error = reason;
    log(`pink citation failed (attempt ${c.attempts}): ${(e as Error)?.message ?? e}`);
    if (isThrottle(e)) noteThrottle("cite");
    if (c.attempts > CITE_BACKOFF_MIN.length) {
      log(`GAVE UP on pink citation "${c.text}"`);
      delete state.cites?.[id];
      save();
      const doc = (await api.listItems(true).catch(() => [])).find((i) => i.id === c.docId);
      if (doc) {
        const words = await wordsOf(doc, c.pageNo);
        await editNotes(
          doc.id,
          c.pageId,
          noteColumn(words),
          [{ text: `(!) Couldn't fetch this citation: ${reason}`, anchor: c.box }],
          marginText(words),
        ).catch((err) => log("cite failure note failed", (err as Error)?.message ?? err));
      }
    } else {
      c.dueAt = Date.now() + CITE_BACKOFF_MIN[c.attempts - 1] * 60_000;
      save();
    }
  } finally {
    citing.delete(id);
  }
}

async function retryDue() {
  for (const [docId, r] of Object.entries(state.retries ?? {})) {
    if (r.nextAt > Date.now() || inflight.has(docId) || throttled()) continue;
    try {
      const doc = (await api.listItems(true)).find((i) => i.id === docId);
      if (!doc || doc.parent === "trash") {
        delete state.retries?.[docId];
        save();
        continue;
      }
      log(`retrying "${doc.visibleName}" (attempt ${r.attempts + 1}, last error: ${r.error})`);
      await processDoc(doc, true);
    } catch (e) {
      await onError("retry", e);
      const cur = state.retries?.[docId];
      if (cur) {
        cur.nextAt = Date.now() + 60_000;
        save();
      }
    }
  }
}

async function poke() {
  const now = Date.now();
  const items = await api.listItems(true);
  cloudOk();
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
  const st = state.docs[doc.id];
  if (st && st.hash === doc.hash) {
    st.hash = ref.hash;
    st.seen[pageId] = [...(st.seen[pageId] ?? []), crdtKey(dot)];
    save();
  }
}

const withTimeout = <T,>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms)),
  ]);

let poking = false;
setInterval(async () => {
  if (poking || scanning || throttled()) return;
  poking = true;
  try {
    await withTimeout(poke(), 120_000, "poke");
  } catch (e) {
    if (isThrottle(e)) noteThrottle("poke");
    else if (isAuthError(e)) await onError("poke", e);
    else if (!(e instanceof GenerationError || e instanceof HashNotFoundError))
      log("poke error", (e as Error)?.message ?? e);
  } finally {
    poking = false;
  }
}, POKE_MS);

let lastScanOk = Date.now();
setInterval(() => {
  if (Date.now() - lastScanOk > 15 * 60_000 && !throttled()) {
    log("FATAL watchdog: no successful scan for 15 minutes, restarting");
    process.exit(1);
  }
}, 60_000);

let scanning: Promise<void> | null = null;
let again = false;
async function scan() {
  if (throttled()) return;
  if (scanning) {
    again = true;
    return scanning;
  }
  scanning = withTimeout(
    (async () => {
      do {
        again = false;
        const items = await api.listItems(true);
        cloudOk();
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
          if (throttled()) return;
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

async function claudeCanary() {
  try {
    const { stdout } = await run(
      CLAUDE,
      ["-p", "--model", "haiku", "--strict-mcp-config", "--no-session-persistence", "Reply with exactly: ok"],
      { timeout: 120_000, env: { ...process.env, ANTHROPIC_API_KEY: "" } },
    );
    if (!/\bok\b/i.test(stdout)) throw new Error(stdout.slice(0, 200));
    status.lastClaudeOk = Date.now();
    status.lastClaudeError = "";
    log("claude canary ok");
  } catch (e) {
    const err = e as Error & { stdout?: string; stderr?: string };
    status.lastClaudeError = `${err.message} ${err.stdout ?? ""} ${err.stderr ?? ""}`.slice(0, 300);
    log("CLAUDE CANARY FAILED:", status.lastClaudeError);
  }
}

if (process.argv[2] === "test") {
  const doc = (await api.listItems(true)).find((i) => i.id === process.argv[3]) as Entry;
  const ids = pageIds(await api.getContent(doc));
  const pageNo = Number(process.argv[4]);
  const page = (await api.getRmPage(doc, ids[pageNo - 1])) as Block;
  const items = visibleItems(page).filter((b: Block) => !isOurs(page, b));
  await answerPage(
    doc,
    ids[pageNo - 1],
    pageNo,
    items.filter(isHighlight),
    items.filter((b: Block) => isWriting(b) && b.item.value.tool !== 13),
  );
  process.exit(0);
}
if (process.argv[2] === "canary") {
  await claudeCanary();
  process.exit(status.lastClaudeError ? 1 : 0);
}

await scan();
log(`version ${VERSION} lane ${LANE}`);
log(firstRun ? "baseline recorded; watching for green highlights" : "watching for green highlights");
setInterval(() => scan().catch((e) => onError("poll", e)), 120_000);
setInterval(() => retryDue().catch((e) => onError("retry", e)), 20_000);
setInterval(() => citeDue().catch((e) => onError("cite", e)), 20_000);
if (!firstRun) citeBaseline().catch((e) => onError("cite baseline", e));
else state.citeBaseline = { done: true, docs: [] };

setTimeout(claudeCanary, 20_000);
setInterval(claudeCanary, 6 * 60 * 60_000);
setInterval(() => {
  const s = {
    ...status,
    retries: Object.keys(state.retries ?? {}).length,
    cites: Object.keys(state.cites ?? {}).length,
    parked: Object.keys(state.parked ?? {}).length,
    throttled: throttled(),
  };
  log("heartbeat", JSON.stringify(s));
}, 10 * 60_000);
if (process.env.PORT)
  createServer((_req, res) => {
    const ok = Date.now() - status.lastCloudOk < 5 * 60_000 || Date.now() - status.startedAt < 3 * 60_000;
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok, version: VERSION, lane: LANE, retries: state.retries ?? {}, ...status }));
  }).listen(Number(process.env.PORT));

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
