import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { classify, type Doc, folderOptions, titleFromText } from "../app/lib/remarkable/classify";
import { extract } from "../app/lib/remarkable/extract";
import { looksLikeId, pdfText } from "../app/lib/remarkable/text";
import { listDocuments, listFolders, moveToFolder, visibleNameOf } from "../app/lib/remarkable/upload";

const conf = `${process.env.HOME}/.config/rmsend`;
process.env.OPENROUTER_API_KEY ??= readFileSync(`${conf}/openrouter-key`, "utf8").trim();
process.env.REMARKABLE_DEVICE_TOKEN ??= readFileSync(`${conf}/device-token`, "utf8").trim();

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const fail = (msg: string) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

let arg = process.argv.slice(2).join(" ").trim();
if (!arg && existsSync(`${conf}/last-sent`)) arg = readFileSync(`${conf}/last-sent`, "utf8").trim();
if (!arg) fail("usage: rmmove [url | part of the title]  (no argument = the last thing rmsend sent)");

process.stdout.write(dim("Looking it up…\r"));
const [docs, folders] = await Promise.all([listDocuments(), listFolders()]);
let doc: Doc;
let target: (typeof docs)[number] | undefined;
if (/^https?:\/\//.test(arg)) {
  const got = await extract(arg);
  const info = got.kind === "pdf" ? await pdfText(got.pdf).catch(() => null) : null;
  const plain = got.kind === "html" ? got.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") : (info?.firstPages ?? "");
  if (looksLikeId(got.title)) {
    const better = info?.metaTitle && !looksLikeId(info.metaTitle) ? info.metaTitle : await titleFromText(plain, got.title);
    if (better) got.title = better;
  }
  const wanted = visibleNameOf(got.title).toLowerCase();
  target = docs.filter((d) => d.title.toLowerCase() === wanted).sort((a, b) => b.lastModified - a.lastModified)[0];
  if (!target) fail(`"${got.title}" isn't on your tablet`);
  doc = { title: got.title, byline: got.byline, source: got.kind === "html" ? got.source : got.url, text: plain };
} else {
  const q = arg.toLowerCase();
  target = docs.filter((d) => d.title.toLowerCase().includes(q)).sort((a, b) => b.lastModified - a.lastModified)[0];
  if (!target) fail(`nothing on your tablet matches "${arg}"`);
  doc = { title: target.title };
}
const found = target!;

process.stdout.write(`\x1b[K${bold(found.title)} ${dim(`(now in ${found.folder})`)}\n${dim("Asking the classifier…")}\r`);
const options = folderOptions(folders);
const picked = await classify(doc, options).catch(() => null);
process.stdout.write("\x1b[K");

type Choice = { label: string; folder: string | null };
const choices: Choice[] = folders.map((f) => ({ label: f.name, folder: f.name }));
const proposed = picked && picked.folder === null ? picked.proposed : null;
if (proposed && !choices.some((c) => c.folder === proposed))
  choices.push({ label: `+ ${proposed} (new folder)`, folder: proposed });
choices.push({ label: "+ New folder…", folder: null });
let i = Math.max(
  0,
  choices.findIndex((c) => c.folder === (picked?.folder ?? proposed ?? found.folder)),
);

const render = (first = false) => {
  if (!first) process.stdout.write(`\x1b[${choices.length + 1}A`);
  for (const [k, c] of choices.entries()) {
    const tags = [
      c.folder === found.folder && "now",
      c.folder && c.folder === (picked?.folder ?? proposed) && "predicted",
    ].filter(Boolean);
    const tag = tags.length ? dim(` (${tags.join(", ")})`) : "";
    process.stdout.write(`\x1b[K${k === i ? `\x1b[36m❯ ${c.label}\x1b[0m` : `  ${c.label}`}${tag}\n`);
  }
  process.stdout.write(`\x1b[K${dim("↑↓/←→ browse · enter move · esc cancel")}\n`);
};

const pick = await new Promise<Choice | null>((resolve) => {
  if (!process.stdin.isTTY) fail("needs a terminal");
  render(true);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write("\x1b[?25l");
  const done = (c: Choice | null) => {
    process.stdin.setRawMode(false);
    process.stdin.removeAllListeners("data");
    process.stdin.pause();
    process.stdout.write("\x1b[?25h");
    resolve(c);
  };
  process.stdin.on("data", (buf) => {
    const key = buf.toString();
    if (key === "\x1b[A" || key === "\x1b[D" || key === "k") i = (i - 1 + choices.length) % choices.length;
    else if (key === "\x1b[B" || key === "\x1b[C" || key === "j") i = (i + 1) % choices.length;
    else if (key === "\r" || key === "\n") return done(choices[i]);
    else if (key === "\x1b" || key === "q" || key === "\x03") return done(null);
    else return;
    render();
  });
});

if (!pick) {
  console.log(dim(`Left it in ${found.folder}`));
  process.exit(0);
}
let folder = pick.folder;
if (folder === null) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  folder = (await rl.question("New folder name: ")).replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  rl.close();
  if (!folder) {
    console.log(dim(`Left it in ${found.folder}`));
    process.exit(0);
  }
}
if (folder === found.folder) {
  console.log(`Already in ${folder}`);
  process.exit(0);
}
const moved = await moveToFolder(found.id, folder);
console.log(`→ ${moved.folder}${moved.created ? " (new folder)" : ""}`);
process.exit(0);
