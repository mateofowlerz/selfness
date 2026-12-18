import { Readability } from "@mozilla/readability";
import katex from "katex";
import { parseHTML } from "linkedom";
import { Marked } from "marked";
import markedFootnote from "marked-footnote";

export type Origin =
  | { site: "lesswrong"; id: string; host: string }
  | { site: "substack"; id: number; host: string; publicationId?: number };

export type Article = {
  kind: "html";
  origin?: Origin;
  title: string;
  byline?: string;
  date?: string;
  source: string;
  url: string;
  html: string;
};

export type RawPdf = { kind: "pdf"; origin?: Origin; title: string; byline?: string; url: string; pdf: Uint8Array };

export type Extracted = Article | RawPdf;

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36";

async function get(url: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    redirect: "follow",
    headers: { "user-agent": UA, ...(init.headers ?? {}) },
  });
  return res;
}

function tex(src: string, displayMode: boolean) {
  try {
    return katex.renderToString(src, { displayMode, throwOnError: false, output: "html", strict: false });
  } catch {
    return `<code>${src.replace(/</g, "&lt;")}</code>`;
  }
}

type Doc = ReturnType<typeof parseHTML>["document"];

const BLOCKS = "div, p, blockquote, ul, ol, li, h1, h2, h3, h4, h5, h6, figure, table, pre";

function sidenotes(document: Doc, root: Element) {
  const bodies = new Map<string, Element>();
  for (const li of root.querySelectorAll("li.footnote-item[id], ol.footnotes li[id], section[data-footnotes] li[id]")) bodies.set(li.id, li);
  for (const div of root.querySelectorAll("div.footnote")) {
    const id = div.querySelector("a.footnote-number")?.getAttribute("id");
    const content = div.querySelector(".footnote-content");
    if (id && content) bodies.set(id, content);
  }
  let count = 0;
  for (const a of root.querySelectorAll('sup a[href^="#fn"], a.footnote-anchor[href^="#footnote-"], a[data-footnote-ref]')) {
    const body = bodies.get((a.getAttribute("href") ?? "").slice(1));
    if (!body) continue;
    count++;
    for (const back of body.querySelectorAll('.footnote-back-link, a[href^="#fnref"], a.footnote-number, a[data-footnote-backref]')) back.remove();
    const label = (a.textContent ?? "").replace(/[[\]\s]/g, "") || String(count);
    const content = body.querySelector(".footnote-content") ?? body;
    const parts = [...content.childNodes].map((c) =>
      (c as Element).tagName === "P" ? (c as Element).innerHTML : ((c as Element).outerHTML ?? c.textContent ?? ""),
    );
    const note = document.createElement("span");
    note.setAttribute("class", "sidenote");
    note.innerHTML = `<b>${label}</b> ${parts.join(" ").replace(/&nbsp;|&#160;|&#xa0;|\u00a0/gi, " ").trim()}`;
    for (
      let block = note.querySelector(BLOCKS);
      block;
      block = note.querySelector(BLOCKS)
    ) {
      const span = document.createElement("span");
      span.innerHTML = `${block.innerHTML} `;
      block.replaceWith(span);
    }
    const anchor = a.parentElement?.tagName === "SUP" ? a.parentElement : a;
    const ref = document.createElement("sup");
    ref.setAttribute("class", "sidenote-ref");
    ref.textContent = label;
    anchor.replaceWith(ref);
    ref.after(note);
  }
  if (count) for (const el of root.querySelectorAll("ol.footnotes, ol.footnote-section, div.footnote, section[data-footnotes]")) el.remove();
}

function fragment(html: string) {
  const { document } = parseHTML(`<!doctype html><html><body><main>${html}</main></body></html>`);
  return { document, root: document.querySelector("main") as unknown as Element };
}

function absolutize(document: Doc, root: Element, base: string) {
  for (const el of root.querySelectorAll("img, source")) {
    const lazy = el.getAttribute("data-src") || el.getAttribute("data-lazy-src");
    if (lazy) el.setAttribute("src", lazy);
    for (const name of ["srcset", "srcSet", "loading", "sizes"]) el.removeAttribute(name);
    for (const dim of ["width", "height"]) if (el.getAttribute(dim) === "0") el.removeAttribute(dim);
    const src = el.getAttribute("src");
    if (src) {
      try {
        el.setAttribute("src", new URL(src, base).href);
      } catch {}
    }
  }
  for (const a of root.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href") ?? "";
    if (href.startsWith("#")) continue;
    try {
      a.setAttribute("href", new URL(href, base).href);
    } catch {}
  }
  for (const el of root.querySelectorAll("script, style, noscript, iframe, button, svg.lucide, form, input"))
    el.remove();
  for (let details = root.querySelector("details"); details; details = root.querySelector("details")) {
    const section = document.createElement("div");
    const summary = details.querySelector("summary");
    if (summary) {
      const heading = document.createElement("h3");
      heading.innerHTML = summary.innerHTML.replace(/<\/?(p|div)\b[^>]*>/gi, " ").trim();
      summary.replaceWith(heading);
    }
    section.innerHTML = details.innerHTML;
    details.replaceWith(section);
  }
}

function lessWrongId(url: URL) {
  if (!/(^|\.)(lesswrong\.com|alignmentforum\.org|greaterwrong\.com)$/.test(url.hostname)) return null;
  return (
    url.pathname.match(/\/posts\/([A-Za-z0-9]{17})/)?.[1] ?? url.pathname.match(/\/p\/([A-Za-z0-9]{17})/)?.[1] ?? null
  );
}

async function lessWrong(url: URL, id: string): Promise<Article> {
  const host = url.hostname.endsWith("alignmentforum.org") ? "www.alignmentforum.org" : "www.lesswrong.com";
  const query = `{post(input:{selector:{_id:"${id}"}}){result{title postedAt pageUrl user{displayName} coauthors{displayName} contents{html}}}}`;
  const res = await get(`https://${host}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const json = await res.json();
  const post = json?.data?.post?.result;
  if (!post?.contents?.html) throw new Error("LessWrong post not found");
  const { document, root } = fragment(post.contents.html);
  for (const mjx of root.querySelectorAll("mjx-container")) {
    const label = mjx.getAttribute("aria-label");
    if (!label) continue;
    const span = document.createElement("span");
    span.innerHTML = tex(label, mjx.getAttribute("display") === "true");
    mjx.replaceWith(span);
  }
  absolutize(document, root, `https://${host}/`);
  sidenotes(document, root);
  const authors = [post.user?.displayName, ...(post.coauthors ?? []).map((c: { displayName: string }) => c.displayName)]
    .filter(Boolean)
    .join(", ");
  return {
    kind: "html",
    title: post.title,
    byline: authors,
    date: post.postedAt,
    origin: { site: "lesswrong", id, host },
    source: host.replace("www.", ""),
    url: post.pageUrl ?? url.href,
    html: root.innerHTML,
  };
}

async function substackJson(endpoint: string) {
  const sid = process.env.SUBSTACK_SID;
  const res = await get(endpoint, { headers: sid ? { cookie: `substack.sid=${sid}` } : {} });
  if (!res.ok || !res.headers.get("content-type")?.includes("json")) return null;
  return res.json();
}

async function substack(url: URL, slug: string): Promise<Article | null> {
  return substackPost(await substackJson(`${url.origin}/api/v1/posts/${slug}`), url);
}

async function substackById(id: string): Promise<Article | null> {
  const json = await substackJson(`https://substack.com/api/v1/posts/by-id/${id}`);
  const post = json?.post;
  if (!post) return null;
  return substackPost(post, new URL(post.canonical_url ?? "https://substack.com"));
}

type SubstackPost = {
  id: number;
  publication_id?: number;
  title: string;
  subtitle?: string;
  body_html?: string;
  post_date?: string;
  canonical_url?: string;
  publishedBylines?: { name: string }[];
};

function substackPost(post: SubstackPost | null, url: URL): Article | null {
  if (!post?.body_html) return null;
  const { document, root } = fragment(
    `${post.subtitle ? `<p class="subtitle">${post.subtitle}</p>` : ""}${post.body_html}`,
  );
  for (const el of root.querySelectorAll(
    ".image-link-expand, .subscription-widget-wrap, .subscription-widget, .button-wrapper, .captioned-button-wrap, .digest-post-embed, .embedded-post-wrap, .poll-embed",
  ))
    el.remove();
  for (const el of root.querySelectorAll(".latex-rendered")) {
    try {
      const attrs = JSON.parse(el.getAttribute("data-attrs") ?? "{}");
      if (attrs.persistentExpression) el.innerHTML = tex(attrs.persistentExpression, true);
    } catch {}
  }
  absolutize(document, root, url.origin);
  sidenotes(document, root);
  return {
    kind: "html",
    title: post.title,
    byline: (post.publishedBylines ?? []).map((b: { name: string }) => b.name).join(", "),
    date: post.post_date,
    origin: { site: "substack", id: post.id, host: url.hostname, publicationId: post.publication_id },
    source: url.hostname.replace(/^www\./, ""),
    url: post.canonical_url ?? url.href,
    html: root.innerHTML,
  };
}

function arxivId(url: URL) {
  if (!/(^|\.)arxiv\.org$/.test(url.hostname)) return null;
  return url.pathname.match(/\/(?:abs|pdf|html)\/([^/?#]+?)(?:\.pdf)?\/?$/)?.[1] ?? null;
}

async function arxivMeta(id: string) {
  try {
    const res = await get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`);
    const xml = await res.text();
    const entry = xml.split("<entry>")[1] ?? "";
    const clean = (s?: string) => s?.replace(/\s+/g, " ").trim() || undefined;
    const title = clean(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
    const authors = [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => clean(m[1])).filter(Boolean);
    return { title, byline: authors.length ? authors.join(", ") : undefined };
  } catch {
    return {};
  }
}

async function arxivPdf(id: string, title?: string, byline?: string): Promise<RawPdf> {
  const res = await get(`https://arxiv.org/pdf/${id}`);
  if (!res.ok) throw new Error(`arXiv PDF ${res.status}`);
  if (!title) ({ title, byline = byline } = await arxivMeta(id));
  return {
    kind: "pdf",
    title: title ?? `arXiv ${id}`,
    byline,
    url: `https://arxiv.org/abs/${id}`,
    pdf: new Uint8Array(await res.arrayBuffer()),
  };
}

async function arxiv(id: string, raw: boolean): Promise<Extracted> {
  if (raw) return arxivPdf(id);
  const res = await get(`https://arxiv.org/html/${id}/`);
  const body = res.ok ? await res.text() : "";
  const { document } = parseHTML(body);
  const article = document.querySelector("article.ltx_document");
  if (!article || (article.textContent ?? "").trim().length < 2000) return arxivPdf(id);
  const base = res.url.endsWith("/") ? res.url : `${res.url}/`;
  const title = (article.querySelector(".ltx_title_document")?.textContent ?? `arXiv ${id}`)
    .replace(/\s+/g, " ")
    .trim();
  const byline = [...article.querySelectorAll(".ltx_personname")]
    .map((n) => (n.childNodes[0]?.textContent ?? n.textContent ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 8)
    .join(", ");
  for (const m of article.querySelectorAll("math")) {
    const alt = m.getAttribute("alttext");
    if (!alt) continue;
    const span = document.createElement("span");
    span.innerHTML = tex(alt, m.getAttribute("display") === "block");
    m.replaceWith(span);
  }
  for (const el of article.querySelectorAll(
    ".ltx_title_document, .ltx_authors, .ltx_dates, .ltx_page_navbar, .ltx_page_footer, .ltx_role_affiliationtext, .ltx_note_mark + .ltx_note .ltx_note_type",
  ))
    el.remove();
  const notes: string[] = [];
  for (const note of article.querySelectorAll(".ltx_note.ltx_role_footnote")) {
    const mark = note.querySelector(".ltx_note_mark")?.textContent?.trim() ?? String(notes.length + 1);
    const content = note.querySelector(".ltx_note_content");
    content?.querySelector(".ltx_note_mark")?.remove();
    notes.push(`<li value="${mark}">${content?.innerHTML ?? ""}</li>`);
    const sup = document.createElement("sup");
    sup.textContent = mark;
    note.replaceWith(sup);
  }
  if (notes.length) {
    const section = document.createElement("section");
    section.setAttribute("class", "footnotes");
    section.innerHTML = `<h2>Notes</h2><ol>${notes.join("")}</ol>`;
    const bib = article.querySelector(".ltx_bibliography");
    if (bib) bib.before(section);
    else article.append(section);
  }
  for (const img of article.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    if (/^\d{4}\.\d{4,5}(v\d+)?\//.test(src)) img.setAttribute("src", `https://arxiv.org/html/${src}`);
  }
  absolutize(document, article as unknown as Element, base);
  return {
    kind: "html",
    title,
    byline,
    source: `arXiv:${id}`,
    url: `https://arxiv.org/abs/${id}`,
    html: article.innerHTML,
  };
}

async function googleDoc(id: string): Promise<Article> {
  const res = await get(`https://docs.google.com/document/d/${id}/export?format=html`);
  if (!res.ok || new URL(res.url).hostname !== "docs.google.com")
    throw new Error("Google Doc isn't shared by link (set General access → Anyone with the link)");
  const { document } = parseHTML(await res.text());
  const title = (document.querySelector("title")?.textContent ?? "").trim();
  const body = document.querySelector("body") as unknown as Element;
  for (const el of body.querySelectorAll("[class], [style]")) {
    const cls = el.getAttribute("class") ?? "";
    el.removeAttribute("style");
    el.removeAttribute("class");
    if (/\bsubtitle\b/.test(cls)) el.setAttribute("class", "subtitle");
  }
  for (const a of body.querySelectorAll('a[href^="https://www.google.com/url"]')) {
    const target = new URL(a.getAttribute("href") ?? "").searchParams.get("q");
    if (target) a.setAttribute("href", target);
  }
  const first = body.querySelector("h1, p.title");
  const docTitle = first?.textContent?.trim() || title || "Google Doc";
  if (first && first.textContent?.trim() === docTitle) first.remove();
  absolutize(document, body, "https://docs.google.com/");
  return {
    kind: "html",
    title: docTitle,
    source: "Google Docs",
    url: `https://docs.google.com/document/d/${id}`,
    html: body.innerHTML,
  };
}

const footnoteMarked = new Marked().use(markedFootnote());

async function forethought(url: URL): Promise<Article | null> {
  if (!/(^|\.)forethought\.org$/.test(url.hostname) || !/^\/research\/[^/]+/.test(url.pathname)) return null;
  const res = await get(url.href);
  if (!res.ok) return null;
  const json = (await res.text()).match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)?.[1];
  type Fields = {
    title?: string;
    publishedAt?: string;
    authors?: { fields?: { name?: string } }[];
    sections?: { fields?: { body?: string } }[];
  };
  let article: Fields | undefined;
  try {
    article = JSON.parse(json ?? "")?.props?.pageProps?.article?.fields;
  } catch {}
  const markdown = article?.sections
    ?.map((s) => s.fields?.body ?? "")
    .join("\n\n")
    .trim();
  if (!article?.title || !markdown) return null;
  const math: string[] = [];
  const withMath = markdown
    .replace(/\n\t/g, "\n    ")
    .replace(/^:::[\w-]*[ \t]*\n([\s\S]*?)\n:::[ \t]*$/gm, '<div class="image-caption">\n\n$1\n\n</div>')
    .replace(/\$\$([\s\S]+?)\$\$/g, (all, src: string, at: number, whole: string) => {
    const display = /(^|\n)\s*$/.test(whole.slice(0, at)) && /^\s*(\n|$)/.test(whole.slice(at + all.length));
    math.push(tex(src.trim(), display));
    return `MATHPH${math.length - 1}X`;
  });
  const html = (await footnoteMarked.parse(withMath)).replace(/MATHPH(\d+)X/g, (_, i) => math[Number(i)]);
  const { document, root } = fragment(html);
  for (const img of root.querySelectorAll("img")) {
    const src = img.getAttribute("src") ?? "";
    if (/images\.ctfassets\.net/.test(src) && !src.includes("?")) img.setAttribute("src", `${src}?w=1600`);
    const caption = img.getAttribute("title");
    const parent = img.parentElement;
    const figure = document.createElement("figure");
    figure.innerHTML = `${img.outerHTML}${caption ? `<figcaption>${caption}</figcaption>` : ""}`;
    figure.querySelector("img")?.removeAttribute("title");
    if (parent?.tagName === "P" && parent.textContent?.trim() === "" && parent.children.length === 1)
      parent.replaceWith(figure);
    else img.replaceWith(figure);
  }
  sidenotes(document, root);
  absolutize(document, root, res.url);
  const authors = (article.authors ?? []).map((a) => a.fields?.name).filter(Boolean);
  return {
    kind: "html",
    title: article.title,
    byline: authors.length ? authors.join(", ") : undefined,
    date: article.publishedAt,
    source: "forethought.org",
    url: res.url,
    html: root.innerHTML,
  };
}

async function generic(url: URL): Promise<Extracted> {
  const res = await get(url.href);
  if (!res.ok) throw new Error(`Fetch failed: ${res.status}`);
  if (res.headers.get("content-type")?.includes("pdf")) {
    const name = decodeURIComponent(url.pathname.split("/").pop() || url.hostname).replace(/\.pdf$/i, "");
    return { kind: "pdf", title: name, url: url.href, pdf: new Uint8Array(await res.arrayBuffer()) };
  }
  const page = await res.text();
  if (/substackcdn\.com/.test(page)) {
    const slug = new URL(res.url).pathname.match(/\/p\/([^/?#]+)/)?.[1];
    if (slug) {
      const post = await substack(new URL(res.url), slug);
      if (post) return post;
    }
  }
  const { document } = parseHTML(page);
  for (const el of document.querySelectorAll(".sr-only, .visually-hidden, .screen-reader-text")) el.remove();
  const parsed = new Readability(document as unknown as Document).parse();
  if (!parsed?.content) throw new Error("Could not extract article text");
  const { document: doc, root } = fragment(parsed.content);
  absolutize(doc, root, res.url);
  return {
    kind: "html",
    title: parsed.title || url.hostname,
    byline: parsed.byline ?? undefined,
    date: parsed.publishedTime ?? undefined,
    source: url.hostname.replace(/^www\./, ""),
    url: res.url,
    html: root.innerHTML,
  };
}

export async function extract(input: string, { raw = false } = {}): Promise<Extracted> {
  const url = new URL(input);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http(s) URLs");
  const gdoc =
    url.hostname === "docs.google.com" ? url.pathname.match(/^\/document\/(?:u\/\d+\/)?d\/([\w-]{20,})/)?.[1] : null;
  if (gdoc) return googleDoc(gdoc);
  const lw = lessWrongId(url);
  if (lw) return lessWrong(url, lw);
  const ft = await forethought(url);
  if (ft) return ft;
  const ax = arxivId(url);
  if (ax) return arxiv(ax, raw);
  const byId = url.hostname.endsWith("substack.com") ? url.pathname.match(/\/p-(\d+)/)?.[1] : null;
  if (byId) {
    const post = await substackById(byId);
    if (post) return post;
  }
  const pub = url.hostname === "open.substack.com" ? url.pathname.match(/^\/pub\/([^/]+)\/p\/([^/?#]+)/) : null;
  if (pub) {
    const post = await substack(new URL(`https://${pub[1]}.substack.com`), pub[2]);
    if (post) return post;
  }
  const slug = url.pathname.match(/^\/p\/([^/?#]+)/)?.[1];
  if (slug && url.hostname.endsWith("substack.com")) {
    const post = await substack(url, slug);
    if (post) return post;
  }
  return generic(url);
}
