import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type Block,
  boxOf,
  findQuestions,
  inMargin,
  isHighlight,
  isSendMark,
  isWriting,
  marginText,
  noteColumn,
  parseBboxHtml,
  passages,
  visibleItems,
  type Word,
} from "../app/lib/remarkable/detect";
import { parseRm } from "../node_modules/rmapi-js/dist/raw.js";
import { RmScene, serializeRmScene } from "../node_modules/rmapi-js/dist/rm6.js";

const run = promisify(execFile);
const CFG = process.env.RM_CONFIG_DIR ?? join(process.env.HOME as string, ".config/rmsend");
const DIR = process.env.RM_FIXTURES ?? join(CFG, "fixtures");
const author = readFileSync(join(CFG, "author-uuid"), "utf8").trim().toLowerCase();
const r = (n: number) => Math.round(n);

function userItems(page: { blocks: Block[] }) {
  const authors: Map<number, string> = page.blocks.find((x: Block) => x.type === "authorIds")?.authors ?? new Map();
  return visibleItems(page).filter((b: Block) => authors.get(b.item.itemId.authorId)?.toLowerCase() !== author);
}

function summarize(page: { blocks: Block[] }, words: Word[]) {
  const items = userItems(page);
  const triggers = [...items.filter(isHighlight), ...items.filter(isSendMark)];
  const writing = items.filter(isWriting).filter((b: Block) => inMargin(boxOf(b), words));
  const { questions } = findQuestions(triggers, writing);
  const col = noteColumn(words);
  return {
    highlights: items.filter(isHighlight).length,
    sendMarks: items.filter(isSendMark).map((b: Block) => {
      const x = boxOf(b);
      return [r(x.x0), r(x.y0)];
    }),
    passages: passages(items.filter((b: Block) => b.type === "sceneGlyphItem")).map((p) => p.text.slice(0, 50)),
    questions: questions.map((q) => [q.id, r(q.box.y0), r(q.box.y1), q.strokes.length]),
    column: { x: r(col.x), width: r(col.width), inMargin: col.inMargin },
    marginWords: marginText(words).length,
  };
}

async function capture(names: string[]) {
  const { remarkable } = await import("rmapi-js");
  const api = await remarkable(readFileSync(join(CFG, "device-token"), "utf8").trim());
  const items = await api.listItems(true);
  mkdirSync(DIR, { recursive: true });
  const docs = items.filter(
    (i) =>
      i.type === "DocumentType" &&
      i.fileType === "pdf" &&
      i.parent !== "trash" &&
      (!names.length || names.some((n) => i.visibleName.includes(n))),
  );
  let saved = 0;
  for (const doc of docs) {
    await new Promise((res) => setTimeout(res, 1500));
    const pages = (await api.getRmPages(doc)) as Map<string, Block>;
    const content = (await api.getContent(doc)) as Block;
    const ids: string[] =
      content.pages ?? content.cPages?.pages?.filter((p: Block) => !p.deleted).map((p: Block) => p.id) ?? [];
    const interesting = [...pages].filter(([, p]) => userItems(p).some((b: Block) => isHighlight(b) || isSendMark(b)));
    if (!interesting.length) continue;
    const tmp = mkdtempSync(join(tmpdir(), "rm-fx-"));
    try {
      writeFileSync(join(tmp, "doc.pdf"), await api.getPdf(doc));
      for (const [pageId, page] of interesting) {
        const pageNo = ids.indexOf(pageId) + 1;
        if (pageNo < 1) continue;
        await run("pdftotext", [
          "-f",
          String(pageNo),
          "-l",
          String(pageNo),
          "-bbox",
          join(tmp, "doc.pdf"),
          join(tmp, "b.html"),
        ]);
        const name = `${doc.visibleName.replace(/[^\w]+/g, "-").slice(0, 40)}-${doc.id.slice(0, 4)}-p${pageNo}`;
        writeFileSync(join(DIR, `${name}.rm`), serializeRmScene(new RmScene(page.blocks)));
        writeFileSync(join(DIR, `${name}.bbox.html`), readFileSync(join(tmp, "b.html")));
        console.log("captured", name);
        saved++;
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  console.log(`${saved} page(s) captured into ${DIR}`);
}

function check(update: boolean) {
  if (!existsSync(DIR)) throw new Error(`no fixtures in ${DIR}; run capture first`);
  const names = readdirSync(DIR)
    .filter((f) => f.endsWith(".rm"))
    .map((f) => f.slice(0, -3));
  let failed = 0;
  for (const name of names) {
    const page = parseRm(new Uint8Array(readFileSync(join(DIR, `${name}.rm`)))) as Block;
    const { words } = parseBboxHtml(readFileSync(join(DIR, `${name}.bbox.html`), "utf8"));
    const got = JSON.stringify(summarize(page, words), null, 1);
    const file = join(DIR, `${name}.expected.json`);
    if (update || !existsSync(file)) {
      writeFileSync(file, got);
      console.log(`${update ? "updated" : "new"}  ${name}`);
    } else if (readFileSync(file, "utf8") === got) console.log(`ok    ${name}`);
    else {
      failed++;
      console.log(
        `FAIL  ${name}\n  expected ${readFileSync(file, "utf8").replace(/\s+/g, " ")}\n  got      ${got.replace(/\s+/g, " ")}`,
      );
    }
  }
  console.log(`${names.length - failed}/${names.length} pages match`);
  process.exit(failed ? 1 : 0);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "capture") await capture(rest);
else check(cmd === "update");
