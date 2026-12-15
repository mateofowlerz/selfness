import { parseHTML } from "linkedom";
import type { Article } from "./extract";
import { linkTitles } from "./links";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const CSS = `
@page { size: 157mm 210mm; margin: 11mm 10mm 13mm 12mm; }

.sidenote { float: right; clear: right; width: 27mm; margin: 0.15em -32mm 0.5em 0; font-family: "Inter", sans-serif; font-size: 6.6pt; line-height: 1.3; color: #111; text-align: left; hyphens: auto; font-style: normal; font-weight: normal; }
.sidenote p { margin: 0 0 0.3em; text-align: left; }
.sidenote b { font-weight: 600; }
.linknote { color: #444; font-size: 6pt; overflow-wrap: anywhere; hyphens: none; }
.sidenote-ref { font-family: "Inter", sans-serif; font-size: 0.7em; font-weight: 600; }
html { font-family: "Literata", "Noto Serif", "Noto Sans Math", "Noto Sans Symbols 2", "Noto Sans Symbols", Georgia, serif; font-size: 10.5pt; line-height: 1.45; color: #000; -webkit-print-color-adjust: exact; }
body { margin: 0 32mm 0 0; hyphens: auto; text-rendering: optimizeLegibility; font-variant-ligatures: common-ligatures; }
header { border-bottom: 1.5px solid #000; padding-bottom: 4mm; margin-bottom: 6mm; }
header h1 { font-size: 16pt; line-height: 1.2; margin: 0 0 2.5mm; font-weight: 700; hyphens: manual; }
header .meta { font-family: "Inter", sans-serif; font-size: 8.5pt; color: #333; }
header .meta a { color: inherit; text-decoration: none; word-break: break-all; }
.subtitle { font-size: 12.5pt; font-style: italic; color: #222; }
p { margin: 0 0 0.7em; text-align: justify; orphans: 3; widows: 3; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; break-after: avoid; margin: 1.3em 0 0.5em; hyphens: manual; }
h1 { font-size: 16pt; } h2 { font-size: 14pt; } h3 { font-size: 12.5pt; } h4, h5, h6 { font-size: 11pt; }
a { color: #000; text-decoration: underline; text-decoration-thickness: 0.5px; overflow-wrap: anywhere; }
p:has(a[href^="http"]:not(:has(*))) { text-align: left; }
img, video, canvas { max-width: 100%; height: auto; display: block; margin: 0 auto; break-inside: avoid; }
figure { margin: 1em 0; break-inside: avoid; text-align: center; }
figcaption, .image-caption, .ltx_caption { font-size: 9pt; color: #222; margin-top: 2mm; text-align: left; }
blockquote { margin: 0.8em 0; padding-left: 4mm; border-left: 2px solid #000; font-style: italic; }
pre, code { font-family: "JetBrains Mono", monospace; font-size: 8.5pt; }
pre { white-space: pre-wrap; word-break: break-word; border: 1px solid #999; padding: 2.5mm; break-inside: avoid; }
table { border-collapse: collapse; font-size: 8.5pt; margin: 1em auto; max-width: 100%; break-inside: avoid; }
td, th { border: 1px solid #888; padding: 1mm 1.5mm; vertical-align: top; }
.ltx_tabular td, .ltx_tabular th, .ltx_eqn_table td { border: none; }
table.ltx_eqn_table { font-size: inherit; width: 100%; margin: 0.6em 0; }
.ltx_eqn_eqno { text-align: right; font-size: 9pt; width: 8mm; }
hr { border: none; border-top: 1px solid #000; margin: 1.5em 0; }
ul, ol { padding-left: 6mm; } li { margin-bottom: 0.25em; }
sup, sub { line-height: 0; }
.katex { font-size: 1.05em; }
.katex-display { overflow: hidden; margin: 0.8em 0; break-inside: avoid; }
.footnotes, .footnote, .ltx_bibliography { font-size: 9pt; }
.ltx_bibitem { margin-bottom: 0.4em; }
.ltx_equation, .ltx_equationgroup { width: 100%; }
.ltx_tag_equation { float: right; }
.captioned-image-container { margin: 1em 0; }
`;

export function shortLink(href: string) {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return href;
  }
  const host = u.hostname.replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  if (/(^|\.)(lesswrong\.com|alignmentforum\.org|greaterwrong\.com)$/.test(host) && parts[0] === "posts" && parts[2])
    return `${host} › ${parts[2].replace(/-/g, " ")}`;
  if (/(^|\.)arxiv\.org$/.test(host) && parts[1]) return `arxiv.org › ${parts[1].replace(/\.pdf$/, "")}`;
  if (/wikipedia\.org$/.test(host) && parts[0] === "wiki" && parts[1])
    return `Wikipedia › ${decodeURIComponent(parts[1]).replace(/_/g, " ")}`;
  if (host.endsWith("substack.com") && parts[0] === "p" && parts[1]) return `${host} › ${parts[1].replace(/-/g, " ")}`;
  const path = decodeURIComponent(u.pathname.replace(/\/$/, ""));
  const full = `${host}${path}`;
  return full.length > 60 ? `${full.slice(0, 59)}…` : full;
}

function linkHrefs(html: string) {
  return [...html.matchAll(/<a\b[^>]*\bhref="(https?:\/\/[^"]+)"/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
}

function linkNotes(html: string, titles?: Map<string, string>) {
  const { document } = parseHTML(`<!doctype html><html><body><main>${html}</main></body></html>`);
  const root = document.querySelector("main");
  if (!root) return html;
  let lastLabel = "";
  for (const a of root.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href") ?? "";
    if (!/^https?:\/\//.test(href)) continue;
    if (a.closest(".sidenote, .sidenote-ref, figcaption, .footnotes, .ltx_bibliography")) continue;
    const text = (a.textContent ?? "").trim();
    if (!text || a.querySelector("img") || href.replace(/\/$/, "").endsWith(text.replace(/\/$/, ""))) continue;
    const block = a.closest("p, li, blockquote, td, h1, h2, h3, h4, h5, h6") ?? root;
    const cited: Set<string> = ((block as unknown as { __cited?: Set<string> }).__cited ??= new Set());
    let key = href;
    try {
      key = new URL(href).href;
    } catch {}
    const label = titles?.get(key) ?? shortLink(href);
    if (cited.has(label) || label === lastLabel) continue;
    cited.add(label);
    lastLabel = label;
    const note = document.createElement("span");
    note.setAttribute("class", "sidenote linknote");
    note.textContent = `↗ ${label}`;
    a.after(note);
  }
  return root.innerHTML;
}

export function articleHtml(a: Article, titles?: Map<string, string>) {
  const date = a.date
    ? new Date(a.date).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })
    : "";
  const meta = [a.byline, date, a.source]
    .filter((s): s is string => Boolean(s))
    .map(esc)
    .join(" · ");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(a.title)}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.css">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Literata:ital,opsz,wght@0,7..72,400;0,7..72,700;1,7..72,400&family=Inter:wght@400;600&family=JetBrains+Mono&family=Noto+Serif:ital,wght@0,400;0,700;1,400&family=Noto+Sans+Math&family=Noto+Sans+Symbols+2&family=Noto+Sans+Symbols&display=block">
<style>${CSS}</style></head><body>
<header><h1>${esc(a.title)}</h1><div class="meta">${meta}<br><a href="${esc(a.url)}">${esc(a.url)}</a></div></header>
<main>${linkNotes(a.html, titles)}</main></body></html>`;
}

async function launch() {
  const puppeteer = (await import("puppeteer-core")).default;
  if (process.env.VERCEL) {
    const chromium = (await import("@sparticuz/chromium")).default;
    return puppeteer.launch({ args: chromium.args, executablePath: await chromium.executablePath(), headless: true });
  }
  return puppeteer.launch({
    executablePath: process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
  });
}

export async function renderPdf(a: Article) {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36",
    );
    await page.setContent(articleHtml(a, await linkTitles(linkHrefs(a.html))), { waitUntil: "load", timeout: 45_000 }).catch(() => {});
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(
        [...document.images].map((img) =>
          img.complete
            ? null
            : new Promise((r) => {
                img.onload = img.onerror = r;
                setTimeout(r, 8000);
              }),
        ),
      );
      for (const img of [...document.images]) if (!img.naturalWidth) img.remove();
    });
    const pdf = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate:
        '<div style="width:100%;font-family:sans-serif;font-size:7pt;color:#555;text-align:center;padding-bottom:3mm"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
    return new Uint8Array(pdf);
  } finally {
    await browser.close();
  }
}
