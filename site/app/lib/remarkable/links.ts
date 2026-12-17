const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36";

const decode = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const hostOf = (u: URL) => u.hostname.replace(/^www\./, "");

function arxivIdOf(u: URL) {
  if (!/(^|\.)arxiv\.org$/.test(u.hostname)) return null;
  return u.pathname.match(/\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})/i)?.[1] ?? null;
}

function lwIdOf(u: URL) {
  if (!/(^|\.)(lesswrong\.com|alignmentforum\.org|greaterwrong\.com)$/.test(u.hostname)) return null;
  return u.pathname.match(/^\/(?:posts|s\/[A-Za-z0-9]+\/p)\/([A-Za-z0-9]{17})/)?.[1] ?? null;
}

async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T) {
  return Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);
}

async function arxivTitles(ids: string[]) {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    try {
      const res = await fetch(
        `https://export.arxiv.org/api/query?id_list=${batch.join(",")}&max_results=${batch.length}`,
        { headers: { "user-agent": UA }, signal: AbortSignal.timeout(10_000) },
      );
      const xml = await res.text();
      for (const entry of xml.split("<entry>").slice(1)) {
        const id = entry.match(/<id>https?:\/\/arxiv\.org\/abs\/([^<]+?)(?:v\d+)?<\/id>/)?.[1];
        const title = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1];
        if (id && title) out.set(id, decode(title));
      }
    } catch {}
  }
  return out;
}

async function lwTitles(ids: string[]) {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const query = `{${ids.map((id, i) => `p${i}: post(input:{selector:{_id:"${id}"}}){result{title}}`).join(" ")}}`;
  try {
    const res = await fetch("https://www.lesswrong.com/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json();
    ids.forEach((id, i) => {
      const t = json?.data?.[`p${i}`]?.result?.title;
      if (t) out.set(id, t);
    });
  } catch {}
  return out;
}

function cleanPageTitle(title: string, site?: string) {
  const parts = title.split(/\s+[|–—-]\s+/);
  if (parts.length > 1) {
    const last = parts[parts.length - 1].toLowerCase();
    if ((site && last.includes(site.toLowerCase())) || parts[parts.length - 1].split(" ").length <= 3)
      return parts.slice(0, -1).join(" – ");
  }
  return title;
}

async function pageTitle(url: string) {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml" },
      redirect: "follow",
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) return null;
    const reader = res.body?.getReader();
    if (!reader) return null;
    let html = "";
    while (html.length < 300_000) {
      const { done, value } = await reader.read();
      if (done) break;
      html += new TextDecoder().decode(value);
      if (/<\/head>/i.test(html)) break;
    }
    reader.cancel().catch(() => {});
    const meta = (name: string) =>
      html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']+)["']`, "i"))?.[1] ??
      html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${name}["']`, "i"))?.[1];
    const raw = meta("og:title") ?? meta("twitter:title") ?? html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
    if (!raw) return null;
    const site = meta("og:site_name");
    const title = cleanPageTitle(decode(raw), site ? decode(site) : undefined);
    return title.length > 2 ? title : null;
  } catch {
    return null;
  }
}

async function pdfTitle(url: string) {
  try {
    const res = await fetch(url, { headers: { "user-agent": UA }, redirect: "follow", signal: AbortSignal.timeout(10_000) });
    if (!res.ok || Number(res.headers.get("content-length") ?? 0) > 25_000_000) return null;
    const data = new Uint8Array(await res.arrayBuffer());
    if (String.fromCharCode(...data.slice(0, 4)) !== "%PDF") return null;
    const worker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await getDocument({ data }).promise;
    const meta = ((await doc.getMetadata().catch(() => null)) as { info?: { Title?: string } } | null)?.info?.Title?.trim();
    if (meta && meta.length > 8 && /\s/.test(meta) && !/\.(docx?|pdf|tex)$/i.test(meta) && !/^untitled/i.test(meta))
      return meta;
    const page = await doc.getPage(1);
    const height = page.getViewport({ scale: 1 }).height;
    const items = ((await page.getTextContent()).items as { str?: string; transform: number[] }[])
      .filter((i) => i.str?.trim() && i.transform[5] > height * 0.4)
      .map((i) => ({ str: i.str as string, y: Math.round(i.transform[5]), size: Math.hypot(i.transform[2], i.transform[3]) }));
    const biggest = Math.max(0, ...items.map((i) => i.size));
    const lines = new Map<number, string>();
    for (const i of items.filter((i) => i.size >= biggest * 0.75)) lines.set(i.y, (lines.get(i.y) ?? "") + i.str);
    let title = [...lines.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, t]) => t)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (title && title === title.toUpperCase())
      title = title
        .split(" ")
        .map((w, i) =>
          i > 0 && /^(OF|AND|THE|A|AN|IN|ON|FOR|TO|WITH|BY|VIA|OR)$/.test(w)
            ? w.toLowerCase()
            : w.replace(/[A-Z]{5,}|[A-Z]+(?=-)|(?<=-)[A-Z]+/g, (x) => x[0] + x.slice(1).toLowerCase()),
        )
        .join(" ");
    return title.length > 3 && title.length < 200 ? title : null;
  } catch {
    return null;
  }
}

export function fallbackTitle(u: URL) {
  const host = hostOf(u);
  const parts = u.pathname.split("/").filter(Boolean);
  if (/wikipedia\.org$/.test(host) && parts[0] === "wiki" && parts[1])
    return `${decodeURIComponent(parts[1]).replace(/_/g, " ")} (Wikipedia)`;
  if (/(^|\.)(x|twitter)\.com$/.test(host) && parts[0]) return `Post by @${parts[0]} on X`;
  const last = parts.length ? decodeURIComponent(parts[parts.length - 1]).replace(/\.(pdf|html?)$/i, "") : "";
  const words = last
    .replace(/-[0-9a-f]{8,}$/i, "")
    .replace(/[-_]+/g, " ")
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
  return words && /[a-z]{3}/i.test(words) && !/^\d+$/.test(words) ? `${words} (${host})` : host;
}

export async function linkTitles(hrefs: string[], budgetMs = 20_000, { fallback = true } = {}) {
  const urls = [...new Set(hrefs)].flatMap((h) => {
    try {
      return [new URL(h)];
    } catch {
      return [];
    }
  });
  const titles = new Map<string, string>();
  const ax = new Map<string, URL[]>();
  const lw = new Map<string, URL[]>();
  const rest: URL[] = [];
  for (const u of urls) {
    const a = arxivIdOf(u);
    const l = lwIdOf(u);
    if (a) ax.set(a, [...(ax.get(a) ?? []), u]);
    else if (l) lw.set(l, [...(lw.get(l) ?? []), u]);
    else if (/wikipedia\.org$/.test(u.hostname) || /(^|\.)(x|twitter)\.com$/.test(u.hostname))
      titles.set(u.href, fallbackTitle(u));
    else rest.push(u);
  }
  const work = async () => {
    const [axT, lwT] = await Promise.all([arxivTitles([...ax.keys()]), lwTitles([...lw.keys()])]);
    for (const [id, us] of ax) for (const u of us) if (axT.get(id)) titles.set(u.href, `${axT.get(id)} (arXiv)`);
    for (const [id, us] of lw) for (const u of us) if (lwT.get(id)) titles.set(u.href, lwT.get(id) as string);
    const queue = [...rest];
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let u = queue.shift(); u; u = queue.shift()) {
          const t = /\.pdf$/i.test(u.pathname) ? await pdfTitle(u.href) : await pageTitle(u.href);
          if (t) titles.set(u.href, `${t} (${hostOf(u)})`);
        }
      }),
    );
  };
  await withTimeout(work(), budgetMs, undefined);
  if (fallback) for (const u of urls) if (!titles.has(u.href)) titles.set(u.href, fallbackTitle(u));
  for (const [k, v] of titles) titles.set(k, v.length > 110 ? `${v.slice(0, 108)}…` : v);
  return titles;
}

export type ArticleLink = { href: string; text: string; context: string };

export async function articleLinks(html: string): Promise<ArticleLink[]> {
  const { parseHTML } = await import("linkedom");
  const { document } = parseHTML(`<!doctype html><html><body><main>${html}</main></body></html>`);
  const out: ArticleLink[] = [];
  for (const a of document.querySelectorAll("main a[href]")) {
    const href = a.getAttribute("href") ?? "";
    if (!/^https?:\/\//.test(href) || a.closest(".sidenote-ref")) continue;
    const text = (a.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const block = a.closest("p, li, blockquote, td, h1, h2, h3, h4, h5, h6, .sidenote");
    out.push({ href, text, context: (block?.textContent ?? text).replace(/\s+/g, " ").trim().slice(0, 400) });
  }
  return out;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

export function linksUnder(highlight: string, links: ArticleLink[]) {
  const want = norm(highlight);
  if (want.length < 2) return [];
  const exact = links.filter((l) => {
    const t = norm(l.text);
    return t.length > 2 && (want.includes(t) || t.includes(want));
  });
  if (exact.length)
    return exact.filter(
      (l) => !exact.some((o) => o !== l && o.href !== l.href && norm(o.text).length > norm(l.text).length && norm(o.text).includes(norm(l.text))),
    );
  const words = want.split(" ").filter((w) => w.length > 3);
  return links.filter((l) => {
    const t = norm(l.text);
    return words.length > 0 && words.filter((w) => t.includes(w)).length >= Math.max(2, Math.ceil(words.length * 0.6));
  });
}

export function canonicalId(href: string) {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return href;
  }
  const lw = u.pathname.match(/^\/(?:posts|s\/[A-Za-z0-9]+\/p)\/([A-Za-z0-9]{17})/)?.[1];
  if (lw && /(^|\.)(lesswrong\.com|alignmentforum\.org|greaterwrong\.com)$/.test(u.hostname)) return `lw:${lw}`;
  const ax = /(^|\.)arxiv\.org$/.test(u.hostname)
    ? u.pathname.match(/\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})/i)?.[1]
    : null;
  if (ax) return `arxiv:${ax}`;
  if (u.hostname === "doi.org" || u.hostname === "dx.doi.org") return `doi:${u.pathname.slice(1).toLowerCase()}`;
  return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}`.toLowerCase();
}
