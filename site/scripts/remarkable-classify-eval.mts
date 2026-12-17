import { readFileSync, writeFileSync } from "node:fs";
import { classify, type Doc, folderOptions, jevChoice } from "../app/lib/remarkable/classify";

const dir = `${process.env.HOME}/.config/rmsend/classify-eval`;
process.env.OPENROUTER_API_KEY ??= readFileSync(`${process.env.HOME}/.config/rmsend/openrouter-key`, "utf8").trim();
type Row = Doc & { folder: string | null };
const load = (f: string) =>
  readFileSync(`${dir}/${f}`, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Row);
const rows = [...load("library.jsonl"), ...load("negatives.jsonl")].map((r) => ({
  ...r,
  folder: r.folder === "Other" ? null : r.folder,
}));
const library = rows.filter((r) => r.folder);
const optionsFor = (row: Row) => {
  const names = [...new Set(library.map((r) => r.folder!))];
  return folderOptions(
    names.map((name) => ({ name, titles: library.filter((r) => r.folder === name && r !== row).map((r) => r.title) })),
  );
};

async function pool<T, U>(items: T[], n: number, fn: (t: T) => Promise<U>) {
  const out: U[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

const engines = (process.argv[2] ?? "llm,jev").split(",");
const report: Record<string, unknown> = {};
for (const engine of engines) {
  const t0 = Date.now();
  const results = await pool(rows, 6, async (row) => {
    const start = Date.now();
    if (engine.startsWith("jev")) {
      const options = optionsFor(row);
      const raw = await jevChoice(row, options).catch((e) => ({ folder: null, confidence: -1, error: String(e) }));
      return { row, raw, ms: Date.now() - start };
    }
    const got = await classify(row, optionsFor(row), engine);
    return { row, got, ms: Date.now() - start };
  });
  const score = (pred: (r: (typeof results)[number]) => string | null) => {
    let right = 0,
      wrongFolder = 0,
      falseAsk = 0,
      askHit = 0,
      askMiss = 0;
    const misses: string[] = [];
    for (const r of results) {
      const p = pred(r);
      if (r.row.folder) {
        if (p === r.row.folder) right++;
        else if (p === null) {
          falseAsk++;
          misses.push(`asked: ${r.row.title} [${r.row.folder}]`);
        } else {
          wrongFolder++;
          misses.push(`${r.row.title} [${r.row.folder}] → ${p}`);
        }
      } else if (p === null) askHit++;
      else {
        askMiss++;
        misses.push(`should ask: ${r.row.title} → ${p}`);
      }
    }
    const pos = right + wrongFolder + falseAsk,
      neg = askHit + askMiss;
    return { right: `${right}/${pos}`, wrongFolder, falseAsk, asksWhenNothingFits: `${askHit}/${neg}`, misses };
  };
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const timing = `median ${ms[ms.length >> 1]}ms, p90 ${ms[Math.floor(ms.length * 0.9)]}ms, total ${((Date.now() - t0) / 1000).toFixed(0)}s`;
  if (engine.startsWith("jev")) {
    for (const t of [0, 0.3, 0.4, 0.5, 0.6, 0.7]) {
      const s = score((r: any) => (r.raw.folder && r.raw.confidence >= t ? r.raw.folder : null));
      report[`${engine} threshold ${t}`] = { ...s, misses: t === 0.5 ? s.misses : undefined };
      console.log(
        engine,
        "t=" + t,
        s.right,
        "wrong",
        s.wrongFolder,
        "falseAsk",
        s.falseAsk,
        "ask",
        s.asksWhenNothingFits,
      );
    }
    console.log(timing);
  } else {
    const s = score((r: any) => r.got?.folder ?? null);
    report[engine] = s;
    console.log(engine, s.right, "wrong", s.wrongFolder, "falseAsk", s.falseAsk, "ask", s.asksWhenNothingFits, timing);
  }
}
writeFileSync(`${dir}/report.json`, JSON.stringify(report, null, 1));
console.log(`misses in ${dir}/report.json`);
