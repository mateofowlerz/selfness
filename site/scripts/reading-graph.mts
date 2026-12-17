// Builds an Obsidian reading graph from the reMarkable library: one note per reading,
// "cites" links from every link in its source, and "pulled" links from pink highlights.
// Read-only on the reMarkable cloud. usage: tsx scripts/reading-graph.mts [--full]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remarkable } from "rmapi-js";
import { type Block, boxOf, isCite, parseBboxHtml, visibleItems } from "../app/lib/remarkable/detect";
import { extract } from "../app/lib/remarkable/extract";
import {
  type ArticleLink,
  articleLinks,
  canonicalId,
  fallbackTitle,
  linksUnder,
  linkTitles,
} from "../app/lib/remarkable/links";

const HOME = process.env.HOME as string;
const CFG = join(HOME, ".config/rmsend");
const VAULT =
  process.env.GRAPH_VAULT ?? join(HOME, "Library/Mobile Documents/com~apple~CloudDocs/Obsidian/icloud/Reading graph");
const CACHE = join(CFG, "graph-cache.json");
const INDEX = join(CFG, "graph-notes.json");
const SOURCE_TTL = 30 * 24 * 60 * 60_000;
const KEEP = "## My notes";
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

type Pink = { page: number; text: string; hrefs: string[] };
type DocCache = { hash: string; source: string | null; pinks: Pink[] };
type SourceCache = { at: number; title: string; links: ArticleLink[] };
type Cache = {
  docs: Record<string, DocCache>;
  sources: Record<string, SourceCache>;
  titles: Record<string, string>;
  misses?: Record<string, number>;
};

const cache: Cache = existsSync(CACHE)
  ? JSON.parse(readFileSync(CACHE, "utf8"))
  : { docs: {}, sources: {}, titles: {} };
const saveCache = () => writeFileSync(CACHE, JSON.stringify(cache));
const full = process.argv.includes("--full");

const me = readFileSync(join(CFG, "author-uuid"), "utf8").trim().toLowerCase();
const api = await remarkable(readFileSync(join(CFG, "device-token"), "utf8").trim());
const items = await api.listItems(true);
const byId = new Map(items.map((i) => [i.id, i]));
const pathOf = (id?: string): string => {
  const f = id ? byId.get(id) : undefined;
  return f && f.type === "CollectionType" ? [pathOf(f.parent), f.visibleName].filter(Boolean).join("/") : "";
};
const docs = items.filter(
  (i) =>
    i.type === "DocumentType" &&
    i.fileType === "pdf" &&
    i.parent !== "trash" &&
    !i.visibleName.startsWith("[test]") &&
    !["Learn the basics", "Go further"].includes(i.visibleName),
);

function sourceOf(firstPage: string) {
  const url = firstPage.match(/https?:\/\/\S+(?:\n[^\s]+)?/)?.[0]?.replace(/\n/g, "");
  const ax = firstPage.match(/arXiv:(\d{4}\.\d{4,5})/)?.[1];
  return url ?? (ax ? `https://arxiv.org/abs/${ax}` : null);
}

async function source(url: string) {
  const hit = cache.sources[url];
  if (hit && !full && Date.now() - hit.at < SOURCE_TTL) return hit;
  try {
    const a = await extract(url);
    const entry = { at: Date.now(), title: a.title, links: a.kind === "html" ? await articleLinks(a.html) : [] };
    cache.sources[url] = entry;
    return entry;
  } catch (e) {
    log("  source failed", url, (e as Error).message);
    return hit ?? { at: Date.now(), title: "", links: [] };
  }
}

// 1. Read each changed document: where it came from, and its pink highlights.
const tmp = mkdtempSync(join(tmpdir(), "rgraph-"));
let changed = 0;
for (const d of docs) {
  const prev = cache.docs[d.id];
  if (prev && prev.hash === d.hash && !full) continue;
  changed++;
  try {
    await new Promise((r) => setTimeout(r, 700));
    let src = prev?.source ?? null;
    const pdf = join(tmp, "d.pdf");
    const pages = (await api.getRmPages(d)) as Map<string, Block>;
    const hasPink = [...pages.values()].some((p) => visibleItems(p).some(isCite));
    if (!prev || hasPink) {
      writeFileSync(pdf, await api.getPdf(d));
      if (!prev) src = sourceOf(execFileSync("pdftotext", ["-f", "1", "-l", "1", pdf, "-"]).toString());
    }
    const links = src ? (await source(src)).links : [];
    const pinks: Pink[] = [];
    if (hasPink) {
      const content = (await api.getContent(d)) as Block;
      const ids: string[] =
        content.pages ?? content.cPages?.pages?.filter((p: Block) => !p.deleted).map((p: Block) => p.id) ?? [];
      for (const [pid, page] of pages) {
        const authors: Map<number, string> =
          page.blocks.find((b: Block) => b.type === "authorIds")?.authors ?? new Map();
        const marks = visibleItems(page).filter(
          (b: Block) => isCite(b) && authors.get(b.item.itemId.authorId)?.toLowerCase() !== me,
        );
        if (!marks.length) continue;
        const n = ids.indexOf(pid) + 1;
        execFileSync("pdftotext", ["-f", String(n), "-l", String(n), "-bbox", pdf, join(tmp, "b.html")]);
        const { words } = parseBboxHtml(readFileSync(join(tmp, "b.html"), "utf8"));
        const groups: { box: ReturnType<typeof boxOf>; text: string[] }[] = [];
        for (const b of marks.sort((p: Block, q: Block) => boxOf(p).y0 - boxOf(q).y0)) {
          const x = boxOf(b);
          const t =
            b.type === "sceneGlyphItem"
              ? String(b.item.value.text ?? "")
              : words
                  .filter((w) => w.y1 > x.y0 - 10 && w.y0 < x.y1 + 10 && w.x1 > x.x0 && w.x0 < x.x1)
                  .map((w) => w.text)
                  .join(" ");
          const g = groups.find((g) => x.y0 < g.box.y1 + 60 && x.y1 > g.box.y0 - 60);
          if (g) {
            g.text.push(t);
            g.box = {
              x0: Math.min(g.box.x0, x.x0),
              y0: Math.min(g.box.y0, x.y0),
              x1: Math.max(g.box.x1, x.x1),
              y1: Math.max(g.box.y1, x.y1),
            };
          } else groups.push({ box: x, text: [t] });
        }
        for (const g of groups) {
          const text = g.text.join(" ").replace(/\s+/g, " ").trim();
          pinks.push({ page: n, text, hrefs: [...new Set(linksUnder(text, links).map((l) => l.href))] });
        }
      }
    }
    cache.docs[d.id] = { hash: d.hash, source: src, pinks };
    saveCache();
    log(`read "${d.visibleName}"${pinks.length ? ` (${pinks.length} pink)` : ""}`);
  } catch (e) {
    log(`failed "${d.visibleName}":`, (e as Error).message);
  }
}
rmSync(tmp, { recursive: true, force: true });

// 2. Load every library source's links, then name every linked work.
for (const d of docs) {
  const src = cache.docs[d.id]?.source;
  if (src) await source(src);
}
saveCache();
const allHrefs = [
  ...new Set(
    docs.flatMap((d) => {
      const src = cache.docs[d.id]?.source;
      return src ? (cache.sources[src]?.links ?? []).map((l) => l.href) : [];
    }),
  ),
];
cache.misses ??= {};
const DAY = 24 * 60 * 60_000;
const missing = allHrefs.filter((h) => !cache.titles[h] && Date.now() - (cache.misses?.[h] ?? 0) > DAY);
if (missing.length) {
  log(`looking up titles for ${missing.length} links`);
  for (let i = 0; i < missing.length; i += 60) {
    const batch = missing.slice(i, i + 60);
    const t = await linkTitles(batch, 90_000, { fallback: false });
    for (const h of batch) {
      const v = t.get(new URL(h).href);
      if (v) cache.titles[h] = v;
      else cache.misses[h] = Date.now();
    }
    saveCache();
  }
}

// 3. Nodes: library readings claim their canonical id first; everything else is a linked work.
const clean = (s: string) =>
  s
    .replace(/^\d+ · /, "")
    .replace(/ · (?:\d+ h(?: \d+ min)?|\d+ min)$/, "")
    .replace(/[\\/:*?"<>|#^[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150);
const titleOf = (href: string) => {
  let t = cache.titles[href];
  if (!t) {
    try {
      t = fallbackTitle(new URL(href));
    } catch {
      t = href;
    }
  }
  return t.replace(/ \([^)]*\)$/, "");
};
const isHomepage = (href: string) => {
  try {
    return new URL(href).pathname.replace(/\/+$/, "") === "";
  } catch {
    return true;
  }
};
const sameTitle = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

type Node = { key: string; name: string; doc?: (typeof docs)[number]; url?: string };
const nodes = new Map<string, Node>();
const usedNames = new Set<string>();
const nameFor = (raw: string, key: string) => {
  let n = clean(raw) || clean(key);
  if (usedNames.has(n.toLowerCase())) n = `${n} (${clean(key.split(/[:/]/).pop() ?? "").slice(0, 10)})`;
  usedNames.add(n.toLowerCase());
  return n;
};
for (const d of docs) {
  const src = cache.docs[d.id]?.source;
  const key = src ? canonicalId(src) : `rm:${d.id}`;
  if (nodes.has(key)) continue;
  const srcTitle = src ? cache.sources[src]?.title : "";
  nodes.set(key, { key, name: nameFor(srcTitle || d.visibleName, key), doc: d, url: src ?? undefined });
}
const byTitle = new Map<string, Node>();
for (const n of nodes.values()) byTitle.set(sameTitle(n.name), n);
const nodeForHref = (href: string) => {
  const key = canonicalId(href);
  let n = nodes.get(key) ?? byTitle.get(sameTitle(clean(titleOf(href))));
  if (n && !nodes.has(key)) nodes.set(key, n);
  if (!n) {
    n = { key, name: nameFor(titleOf(href), key), url: href };
    nodes.set(key, n);
    if (cache.titles[href]) byTitle.set(sameTitle(clean(titleOf(href))), n);
  }
  return n;
};

type Edge = { from: Node; to: Node; text: string };
const cites: Edge[] = [];
const pulled: (Edge & { page: number })[] = [];
const pinkNoLink: { from: Node; page: number; text: string }[] = [];
for (const d of docs) {
  const c = cache.docs[d.id];
  const from = nodes.get(c?.source ? canonicalId(c.source) : `rm:${d.id}`);
  if (!c || !from) continue;
  const seen = new Set<string>();
  for (const l of c.source ? (cache.sources[c.source]?.links ?? []) : []) {
    if (isHomepage(l.href)) continue;
    const to = nodeForHref(l.href);
    if (to === from || seen.has(to.key)) continue;
    seen.add(to.key);
    cites.push({ from, to, text: l.text });
  }
  for (const p of c.pinks) {
    if (!p.hrefs.length) pinkNoLink.push({ from, page: p.page, text: p.text });
    for (const h of p.hrefs) pulled.push({ from, to: nodeForHref(h), text: p.text, page: p.page });
  }
}

// 4. Write notes for readings, pulled works and works cited by 2+ readings; the rest stay unresolved links.
const inbound = new Map<string, Set<string>>();
for (const e of cites) inbound.set(e.to.key, (inbound.get(e.to.key) ?? new Set()).add(e.from.key));
const pulledTo = new Set(pulled.map((e) => e.to.key));
const unique = [...new Set(nodes.values())];
const wanted = unique.filter(
  (n) => n.doc || pulledTo.has(n.key) || (inbound.get(n.key)?.size ?? 0) >= 2,
);
mkdirSync(VAULT, { recursive: true });
const q = (s: string) => JSON.stringify(s);
const link = (n: Node) => `[[${n.name}]]`;
const readTime = (name: string) => name.match(/ · ((?:\d+ h(?: \d+ min)?|\d+ min))$/)?.[1];
const previous: string[] = existsSync(INDEX) ? JSON.parse(readFileSync(INDEX, "utf8")) : [];
const written: string[] = [];
for (const n of wanted) {
  const file = join(VAULT, `${n.name}.md`);
  let mine = `${KEEP}\n`;
  try {
    const old = readFileSync(file, "utf8");
    const i = old.indexOf(KEEP);
    if (i >= 0) mine = old.slice(i);
  } catch {}
  const out = cites.filter((e) => e.from === n);
  const ins = [...new Map(cites.filter((e) => e.to === n).map((e) => [e.from.key, e.from])).values()];
  const pulledOut = pulled.filter((e) => e.from === n);
  const pulledIn = pulled.filter((e) => e.to === n);
  const noLink = pinkNoLink.filter((p) => p.from === n);
  const rt = n.doc ? readTime(n.doc.visibleName) : undefined;
  const fm = [
    "---",
    `title: ${q(n.name)}`,
    n.url ? `url: ${q(n.url)}` : null,
    n.url ? `site: ${q(new URL(n.url).hostname.replace(/^www\./, ""))}` : null,
    `on_tablet: ${Boolean(n.doc)}`,
    n.doc ? `tablet_folder: ${q(pathOf(n.doc.parent) || "/")}` : null,
    rt ? `read_time: ${q(rt)}` : null,
    pulledIn.length ? `pulled_from: [${[...new Set(pulledIn.map((e) => q(link(e.from))))].join(", ")}]` : null,
    `cited_by: ${ins.length}`,
    `tags: [reading${n.doc ? "" : ", not-on-tablet"}${pulledIn.length ? ", pulled" : ""}]`,
    "---",
  ].filter(Boolean);
  const body = [
    `# ${n.name}`,
    n.url ? `[Open original](${n.url})` : "",
    pulledIn.length
      ? `## Pulled from\n${pulledIn.map((e) => `- ${link(e.from)}, p.${e.page}: "${e.text.slice(0, 160)}"`).join("\n")}`
      : "",
    pulledOut.length || noLink.length
      ? `## Pink highlights\n${[
          ...pulledOut.map((e) => `- p.${e.page} "${e.text.slice(0, 160)}" → ${link(e.to)}`),
          ...noLink.map((p) => `- p.${p.page} "${p.text.slice(0, 160)}" (no link under it)`),
        ].join("\n")}`
      : "",
    out.length ? `## Cites\n${out.map((e) => `- ${link(e.to)} ("${e.text.slice(0, 100)}")`).join("\n")}` : "",
    ins.length ? `## Cited by\n${ins.map((f) => `- ${link(f)}`).join("\n")}` : "",
    mine.trimEnd(),
  ].filter(Boolean);
  writeFileSync(file, `${fm.join("\n")}\n\n${body.join("\n\n")}\n`);
  written.push(`${n.name}.md`);
}

const suggestions = unique
  .filter((n) => !n.doc && (inbound.get(n.key)?.size ?? 0) >= 2)
  .sort((a, b) => (inbound.get(b.key)?.size ?? 0) - (inbound.get(a.key)?.size ?? 0))
  .slice(0, 60);
writeFileSync(
  join(VAULT, "_Reading suggestions.md"),
  `# Reading suggestions\n\nCited by several of your readings but not on your tablet yet.\n\n${suggestions
    .map((n) => {
      const by = [...(inbound.get(n.key) ?? [])].map((k) => nodes.get(k) as Node);
      return `- ${link(n)}: cited by ${by.length} (${by.map(link).join(", ")})`;
    })
    .join("\n")}\n`,
);
written.push("_Reading suggestions.md");

// Remove notes this script made earlier that are no longer wanted, unless you wrote in them.
for (const f of previous.filter((f) => !written.includes(f))) {
  const path = join(VAULT, f);
  if (!existsSync(path)) continue;
  const text = readFileSync(path, "utf8");
  const i = text.indexOf(KEEP);
  if (i < 0 || !text.slice(i + KEEP.length).trim()) rmSync(path);
}
writeFileSync(INDEX, JSON.stringify(written));
log(
  `graph: ${docs.length} readings (${changed} re-read), ${unique.length} works, ${cites.length} citations, ${pulled.length} pulled; ${written.length} notes in ${VAULT}`,
);
process.exit(0);
