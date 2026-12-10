import { randomUUID } from "node:crypto";
import { crdtKey } from "rmapi-js";
import { parseRm } from "../../../node_modules/rmapi-js/dist/raw.js";
import { RmScene, serializeRmScene } from "../../../node_modules/rmapi-js/dist/rm6.js";
import type { Stroke } from "./sticky";

type Id = { authorId: number; counter: number };
// biome-ignore lint/suspicious/noExplicitAny: rm6 block shapes
type Block = any;

const Z: Id = { authorId: 0, counter: 0 };
const isId = (v: unknown): v is Id =>
  typeof v === "object" && v !== null && "authorId" in v && "counter" in v && Object.keys(v).length === 2;

function maxCounter(node: unknown, author: number): number {
  if (isId(node)) return node.authorId === author ? node.counter : 0;
  if (node instanceof Map) return Math.max(0, ...[...node.values()].map((v) => maxCounter(v, author)));
  if (Array.isArray(node)) return Math.max(0, ...node.map((v) => maxCounter(v, author)));
  if (node && typeof node === "object" && !(node instanceof Uint8Array))
    return Math.max(0, ...Object.values(node).map((v) => maxCounter(v, author)));
  return 0;
}

function tail(items: { itemId: Id; leftId: Id }[]) {
  const lefts = new Set(items.map((i) => crdtKey(i.leftId)));
  return items.find((i) => !lefts.has(crdtKey(i.itemId)))?.itemId ?? Z;
}

export class PageEditor {
  blocks: Block[];
  author: number;
  #counter: number;
  layer: Id;

  constructor(page: { blocks: Block[] }, authorUuid: string = randomUUID()) {
    this.blocks = page.blocks.map((b) => ({ ...b }));
    const authorsBlock = this.blocks.find((b) => b.type === "authorIds");
    const authors: Map<number, string> = new Map(authorsBlock.authors);
    let author = [...authors.entries()].find(([, uuid]) => uuid.toLowerCase() === authorUuid.toLowerCase())?.[0];
    if (author === undefined) {
      author = Math.max(0, ...authors.keys()) + 1;
      authors.set(author, authorUuid.toLowerCase());
    }
    authorsBlock.authors = authors;
    this.author = author;
    this.#counter = maxCounter(this.blocks, author) + 1;
    this.layer = this.blocks.find((b) => b.type === "sceneLineItem" || b.type === "sceneGlyphItem")?.parentId ??
      this.blocks.find((b) => b.type === "treeNode" && b.nodeId.counter !== 1)?.nodeId ?? { authorId: 0, counter: 11 };
  }

  id(): Id {
    return { authorId: this.author, counter: this.#counter++ };
  }

  lineItems() {
    return this.blocks.filter(
      (b) => (b.type === "sceneLineItem" || b.type === "sceneGlyphItem") && crdtKey(b.parentId) === crdtKey(this.layer),
    );
  }

  visibleLines() {
    return this.blocks.filter((b) => b.type === "sceneLineItem" && b.item.value);
  }

  deleteLines(predicate: (b: Block) => boolean = () => true) {
    for (const b of this.visibleLines()) if (predicate(b)) b.item = { ...b.item, value: undefined, deletedLength: 1 };
  }

  addLine(value: Block) {
    const itemId = this.id();
    this.blocks.push({
      type: "sceneLineItem",
      parentId: this.layer,
      reserved: 0,
      minVersion: 2,
      currentVersion: 2,
      extraData: new Uint8Array(0),
      item: {
        itemId,
        leftId: tail(this.lineItems().map((b) => b.item)),
        rightId: Z,
        deletedLength: 0,
        value: { ...value, timestampId: this.id() },
      },
    });
    return itemId;
  }

  addStrokes(strokes: Stroke[]) {
    return strokes.map((s) =>
      this.addLine({
        tool: s.tool,
        color: s.color,
        thicknessScale: 1,
        startingLength: 0,
        points: s.points.map(([x, y]) => ({ x, y, speed: 0, width: s.width, direction: 0, pressure: 255 })),
      }),
    );
  }

  deleteText() {
    const root = this.blocks.find((b) => b.type === "rootText");
    if (!root) return;
    root.text = {
      ...root.text,
      items: root.text.items.map((i: Block) =>
        typeof i.value === "string" && i.value.length ? { ...i, deletedLength: i.value.length, value: "" } : i,
      ),
    };
    const info = this.blocks.find((b) => b.type === "pageInfo");
    if (info) Object.assign(info, { textCharsCount: 0, textLinesCount: 0 });
  }

  scene() {
    const scene = new RmScene(this.blocks);
    parseRm(serializeRmScene(scene));
    return scene;
  }
}
