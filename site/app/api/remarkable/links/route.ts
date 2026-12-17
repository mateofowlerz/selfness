import { timingSafeEqual } from "node:crypto";
import { extract } from "@/app/lib/remarkable/extract";
import { articleLinks, linksUnder } from "@/app/lib/remarkable/links";

export const runtime = "nodejs";
export const maxDuration = 60;

function authorized(request: Request) {
  const secret = process.env.REMARKABLE_SEND_TOKEN;
  if (!secret) return false;
  const given = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  if (!authorized(request)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const { url, highlight } = (await request.json()) as { url?: string; highlight?: string };
  if (!url) return Response.json({ error: "no url" }, { status: 400 });
  try {
    const doc = await extract(url);
    const links = doc.kind === "html" ? await articleLinks(doc.html) : [];
    return Response.json({
      title: doc.title,
      kind: doc.kind,
      links,
      matches: highlight ? linksUnder(highlight, links) : undefined,
    });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
