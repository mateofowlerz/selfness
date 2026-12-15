// Copies the reader's strokes from a captured page onto a [test] document page, as if drawn on the tablet.
// usage: tsx scripts/remarkable-inject.mts <fixture name> <test doc id> <page no> [--only-highlight | --no-check | --only-check]
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { remarkable } from "rmapi-js";
import { type Block, isHighlight, isSendMark, isWriting, visibleItems } from "../app/lib/remarkable/detect";
import { PageEditor } from "../app/lib/remarkable/editor";
import { parseRm } from "../node_modules/rmapi-js/dist/raw.js";

const CFG = process.env.RM_CONFIG_DIR ?? join(process.env.HOME as string, ".config/rmsend");
const [fixture, docId, pageNoArg, flag] = process.argv.slice(2);
const author = readFileSync(join(CFG, "author-uuid"), "utf8").trim().toLowerCase();
const src = parseRm(new Uint8Array(readFileSync(join(CFG, "fixtures", `${fixture}.rm`)))) as Block;
const authors: Map<number, string> = src.blocks.find((b: Block) => b.type === "authorIds").authors;
const strokes = visibleItems(src).filter(
  (b: Block) =>
    authors.get(b.item.itemId.authorId)?.toLowerCase() !== author &&
    (flag === "--only-check"
      ? isSendMark(b)
      : isHighlight(b) || (flag !== "--only-highlight" && (isWriting(b) || (flag !== "--no-check" && isSendMark(b))))),
);

const api = await remarkable(readFileSync(join(CFG, "device-token"), "utf8").trim());
const doc = (await api.listItems(true)).find((i) => i.id === docId);
if (!doc || !doc.visibleName.startsWith("[test]")) throw new Error("refusing: not a [test] document");
const content = (await api.getContent(doc)) as Block;
const ids: string[] = content.pages ?? content.cPages.pages.filter((p: Block) => !p.deleted).map((p: Block) => p.id);
const pageId = ids[Number(pageNoArg) - 1];
const page = ((await api.getRmPage(doc, pageId)) as Block) ?? {
  blocks: src.blocks.filter(
    (b: Block) => b.type !== "sceneLineItem" && b.type !== "sceneGlyphItem" && b.type !== "rootText",
  ),
};
const ed = new PageEditor(page, randomUUID());
for (const s of strokes) {
  const { timestampId: _t, ...value } = s.item.value;
  ed.addLine(value);
  if (s.type === "sceneGlyphItem") {
    const added = ed.blocks[ed.blocks.length - 1];
    Object.assign(added, { type: "sceneGlyphItem", minVersion: s.minVersion, currentVersion: s.currentVersion });
    added.item.value = s.item.value;
  }
}
await api.putRmPage(doc, pageId, ed.scene() as Block);
console.log(
  `injected ${strokes.length} strokes (${strokes.filter(isHighlight).length} highlight, ${strokes.filter(isSendMark).length} check) into "${doc.visibleName}" p${pageNoArg}`,
);
