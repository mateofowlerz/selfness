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
    about: "Yudkowsky's Sequences and other rationality/epistemics essays: Bayes, evidence, reasoning, fallacies",
  },
  { folder: "ML & research papers", about: "technical ML or statistics papers that are not mainly about AI safety" },
  { folder: "Other", about: "anything that fits none of the above" },
] as const;

export type Folder = (typeof CATEGORIES)[number]["folder"];

export async function classify(doc: { title: string; byline?: string; source?: string; text?: string }) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return null;
  const list = CATEGORIES.map((c) => `- "${c.folder}" (${c.about})`).join("\n");
  const prompt = `Pick the single best folder for this reading.\n\nFolders:\n${list}\n\nTitle: ${doc.title}\nAuthor: ${doc.byline ?? "unknown"}\nSource: ${doc.source ?? "unknown"}\nBeginning:\n${(doc.text ?? "").slice(0, 6000)}\n\nReply with JSON only, copying one quoted folder name exactly: {"folder": "<folder name>"}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: process.env.CLASSIFIER_MODEL ?? "deepseek/deepseek-v4.1-flash",
          messages: [{ role: "user", content: prompt }],
          response_format: { type: "json_object" },
          max_tokens: 400,
          temperature: 0,
          reasoning: { enabled: false },
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const json = await res.json();
      const content = String(json?.choices?.[0]?.message?.content ?? "");
      const answer = String(JSON.parse(content.match(/\{[\s\S]*\}/)?.[0] ?? "{}").folder ?? "")
        .replace(/^["'\s-]+/, "")
        .toLowerCase();
      const match = CATEGORIES.find((c) => answer.startsWith(c.folder.toLowerCase()));
      if (match) return match.folder as Folder;
    } catch {}
  }
  return null;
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
