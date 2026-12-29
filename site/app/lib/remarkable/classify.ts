export const CATEGORIES = [
  {
    folder: "AI motivations",
    about:
      "how training shapes what AIs want: reward-seeking, fitness-seekers, schemers, goal misgeneralization, the behavioral selection model",
  },
  {
    folder: "Control & red-teaming",
    about:
      "AI control, monitoring and red-teaming of possibly-misaligned AIs, oversight protocols, safely deferring to or delegating work to AIs",
  },
  {
    folder: "Gradual disempowerment",
    about:
      "humans losing (or keeping) power as AI spreads, gradual disempowerment, human empowerment, succession, whose values shape the future, liberalism and AI",
  },
  {
    folder: "Threat models & evidence of risk",
    about: "concrete AI takeover or catastrophe scenarios and empirical evidence of AI risk",
  },
  {
    folder: "Strategy",
    about:
      "AI strategy, policy, geopolitics, forecasting AI progress, investing around AI, research and career prioritization",
  },
  {
    folder: "Rationality (Sequences)",
    about:
      "Yudkowsky's Sequences and other rationality/epistemics essays (LessWrong, Slate Star Codex): Bayes, evidence, reasoning, fallacies, decision theory, social dynamics",
  },
  { folder: "ML & research papers", about: "technical ML or statistics papers that are not mainly about AI safety" },
] as const;

const ABOUT: Record<string, string> = Object.fromEntries(CATEGORIES.map((c) => [c.folder, c.about]));
const NOT_A_CATEGORY = new Set(["Reading", "Other"]);

export type FolderOption = { folder: string; about: string };
export type Doc = { title: string; byline?: string; source?: string; text?: string };
export type Classification = { folder: string; confidence?: number } | { folder: null; proposed: string | null };

export function folderOptions(folders: { name: string; titles: string[] }[]): FolderOption[] {
  return folders
    .filter((f) => !NOT_A_CATEGORY.has(f.name))
    .map((f) => ({
      folder: f.name,
      about:
        ABOUT[f.name] ??
        `a folder Mateo made himself for the subject in its name; so far it holds: ${f.titles
          .slice(0, 8)
          .map((t) => `"${t}"`)
          .join(", ")}`,
    }));
}

export function matchFolder(wanted: string, names: string[], create = false) {
  const plain = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const q = plain(wanted);
  const exact = names.find((n) => plain(n) === q);
  if (exact) return exact;
  if (create) {
    const name = cleanName(wanted);
    if (!name) throw new Error("that folder name is empty or too long");
    return name;
  }
  const hits = q ? names.filter((n) => plain(n).includes(q)) : [];
  if (hits.length === 1) return hits[0];
  const list = (hits.length ? hits : names).map((n) => `  ${n}`).join("\n");
  throw new Error(
    hits.length
      ? `"${wanted}" matches more than one folder:\n${list}`
      : `no folder matches "${wanted}". Your folders:\n${list}\nTo make a new one, use --new instead of --to.`,
  );
}

async function openrouter(prompt: string, maxTokens = 400) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OPENROUTER_API_KEY is not set");
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.CLASSIFIER_MODEL ?? "deepseek/deepseek-v4.1-flash",
      messages: [{ role: "user", content: prompt }],
      response_format: { type: "json_object" },
      max_tokens: maxTokens,
      temperature: 0,
      reasoning: { enabled: false },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json();
  const content = String(json?.choices?.[0]?.message?.content ?? "");
  return JSON.parse(content.match(/\{[\s\S]*\}/)?.[0] ?? "{}");
}

const describe = (doc: Doc) =>
  `Title: ${doc.title}\nAuthor: ${doc.byline ?? "unknown"}\nSource: ${doc.source ?? "unknown"}\nBeginning:\n${(doc.text ?? "").slice(0, 6000)}`;

const cleanName = (name: unknown) => {
  const n = String(name ?? "")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return n && n.length <= 60 ? n : null;
};

export async function proposeFolder(doc: Doc, options: FolderOption[]) {
  const list = options.map((o) => `- ${o.folder}`).join("\n");
  try {
    const out = await openrouter(
      `This reading fits none of these folders:\n${list}\n\nPropose a name for a new folder it would go in: short (1-4 words), in the same style as the folders above, broad enough to hold similar readings later.\n\n${describe(doc)}\n\nReply with JSON only: {"folder": "<new folder name>"}`,
      100,
    );
    return cleanName(out.folder);
  } catch {
    return null;
  }
}

async function classifyLlm(doc: Doc, options: FolderOption[]): Promise<Classification | null> {
  const list = options.map((o) => `- "${o.folder}" (${o.about})`).join("\n");
  const prompt = `Pick the folder this reading belongs in.\n\nFolders:\n${list}\n\n${describe(doc)}\n\nIf one folder fits, reply with JSON only, copying its quoted name exactly: {"folder": "<folder name>"}\nIf none of them is a good fit, do not force it: propose a short new folder name instead and reply {"new": "<new folder name>"}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = await openrouter(prompt);
      if (out.new) return { folder: null, proposed: cleanName(out.new) };
      const answer = String(out.folder ?? "")
        .replace(/^["'\s-]+/, "")
        .toLowerCase();
      const match = options.find((o) => answer.startsWith(o.folder.toLowerCase()));
      if (match) return { folder: match.folder };
    } catch {}
  }
  return null;
}

export const CASCADE_THRESHOLD = Number(process.env.CASCADE_THRESHOLD ?? 0.9);
export const JEV_THRESHOLD = Number(process.env.JEV_THRESHOLD ?? 0.5);

export async function jevChoice(doc: Doc, options: FolderOption[]) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OPENROUTER_API_KEY is not set");
  const criteria: Record<string, string> = Object.fromEntries(
    options.map((o, i) => [`f${i}`, `${o.folder}: ${o.about}`]),
  );
  criteria.none = "None of the other folders is a good home for it: it is about some other subject";
  const res = await fetch("https://openrouter.ai/api/v1/decisions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.JEV_MODEL ?? "typesafe/jev-1.14",
      state: {
        title: doc.title,
        author: doc.byline ?? "unknown",
        source: doc.source ?? "unknown",
        beginning: (doc.text ?? "").slice(0, 6000),
      },
      questions: {
        folder: {
          type: "choice",
          instructions: "Which folder of Mateo's reading library should this reading be filed in?",
          criteria,
        },
      },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const answer = (await res.json())?.answers?.folder;
  if (answer?.type !== "choice") throw new Error(`jev: ${JSON.stringify(answer).slice(0, 200)}`);
  const pick = answer.choice === "none" ? null : (options[Number(String(answer.choice).slice(1))]?.folder ?? null);
  return { folder: pick, confidence: Number(answer.probabilities?.[answer.choice] ?? answer.confidence ?? 0) };
}

async function classifyJev(doc: Doc, options: FolderOption[]): Promise<Classification | null> {
  try {
    const { folder, confidence } = await jevChoice(doc, options);
    if (folder && confidence >= JEV_THRESHOLD) return { folder, confidence };
    return { folder: null, proposed: await proposeFolder(doc, options) };
  } catch {
    return classifyLlm(doc, options);
  }
}

export async function classify(doc: Doc, options: FolderOption[], engine = process.env.CLASSIFIER_ENGINE ?? "cascade") {
  if (!process.env.OPENROUTER_API_KEY || !options.length) return null;
  if (engine === "llm") return classifyLlm(doc, options);
  if (engine === "cascade") {
    const jev = await jevChoice(doc, options).catch(() => null);
    if (jev?.folder && jev.confidence >= CASCADE_THRESHOLD) return { folder: jev.folder, confidence: jev.confidence };
    const llm = await classifyLlm(doc, options);
    if (!llm?.folder && jev?.folder && jev.confidence >= JEV_THRESHOLD)
      return { folder: jev.folder, confidence: jev.confidence };
    return llm;
  }
  return classifyJev(doc, options);
}

export async function titleFromText(text: string, hint?: string) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key || !text.trim()) return null;
  const prompt = `Here is the start of a document${hint ? ` (its file name is "${hint}")` : ""}. What is its title? Use the title exactly as the document gives it; if it has none, write a short descriptive one (under 12 words).\n\n"""\n${text.slice(0, 4000)}\n"""\n\nReply with JSON only: {"title": "<title>"}`;
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: process.env.CLASSIFIER_MODEL ?? "deepseek/deepseek-v4.1-flash",
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" },
        max_tokens: 200,
        temperature: 0,
        reasoning: { enabled: false },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const json = await res.json();
    const content = String(json?.choices?.[0]?.message?.content ?? "");
    const title = String(JSON.parse(content.match(/\{[\s\S]*\}/)?.[0] ?? "{}").title ?? "")
      .replace(/\s+/g, " ")
      .trim();
    return title && title.length < 200 ? title : null;
  } catch {
    return null;
  }
}
