import { timingSafeEqual } from "node:crypto";
import { sendToRemarkable } from "@/app/lib/remarkable/send";

export const runtime = "nodejs";
export const maxDuration = 120;

function authorized(request: Request) {
  const secret = process.env.REMARKABLE_SEND_TOKEN;
  if (!secret) return false;
  const given =
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    new URL(request.url).searchParams.get("token") ??
    "";
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function findUrl(text: string) {
  return text.match(/https?:\/\/[^\s<>"']+/)?.[0] ?? null;
}

export async function POST(request: Request) {
  if (!authorized(request)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const params = new URL(request.url).searchParams;
  let body: { url?: string; text?: string; raw?: boolean; preview?: boolean } = {};
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("json")) body = await request.json().catch(() => ({}));
  else if (type.includes("form")) body = Object.fromEntries((await request.formData()).entries()) as typeof body;
  else body = { text: await request.text() };
  const url = findUrl(body.url ?? body.text ?? params.get("url") ?? "");
  if (!url) return Response.json({ error: "no url" }, { status: 400 });
  const raw = Boolean(body.raw) || params.has("raw");
  const preview = Boolean(body.preview) || params.has("preview");
  try {
    const result = await sendToRemarkable(url, { raw, dryRun: preview });
    if (preview)
      return new Response(Buffer.from(result.pdf), {
        headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="preview.pdf"` },
      });
    return Response.json({
      ok: true,
      title: result.title,
      byline: result.byline,
      kind: result.kind,
      bytes: result.bytes,
      markedRead: result.markedRead,
    });
  } catch (err) {
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
