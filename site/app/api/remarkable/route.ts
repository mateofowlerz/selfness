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
  if (!authorized(request))
    return Response.json({ error: "unauthorized", message: "✗ Not sent: bad token" }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const text = await request.text();
  let body: { url?: string; text?: string; raw?: boolean; preview?: boolean; force?: boolean } = {};
  try {
    body = JSON.parse(text);
  } catch {
    const form = new URLSearchParams(text);
    body = { url: form.get("url") ?? undefined, text: decodeURIComponent(text) };
  }
  const url = findUrl(body.url ?? body.text ?? params.get("url") ?? "");
  if (!url) return Response.json({ error: "no url", message: "✗ Not sent: no link found" }, { status: 400 });
  const raw = Boolean(body.raw) || params.has("raw");
  const preview = Boolean(body.preview) || params.has("preview");
  const force = Boolean(body.force) || params.has("force");
  try {
    const result = await sendToRemarkable(url, { raw, dryRun: preview, force });
    if (result.duplicate)
      return Response.json({
        ok: true,
        duplicate: true,
        title: result.title,
        folder: result.duplicate.folder,
        message: `Already on your tablet: ${result.title} (in ${result.duplicate.folder})\nJust deleted it? The tablet may not have synced yet, so send again with --force.`,
      });
    if (preview)
      return new Response(Buffer.from(result.pdf), {
        headers: { "content-type": "application/pdf", "content-disposition": `inline; filename="preview.pdf"` },
      });
    const mark = result.markedRead;
    const warning =
      mark && mark.status !== "marked"
        ? mark.status === "login expired"
          ? `⚠️ ${mark.site} login expired, not marked read`
          : `⚠️ Not marked read on ${mark.site} (${mark.status})`
        : undefined;
    const message = [
      `✓ ${result.title}${"readTime" in result && result.readTime ? ` (${result.readTime})` : ""}${"folder" in result && result.folder ? ` → ${result.folder}` : ""}`,
      mark?.status === "marked" ? `Marked read on ${mark.site}` : warning,
    ]
      .filter(Boolean)
      .join("\n");
    return Response.json({
      ok: true,
      title: result.title,
      byline: result.byline,
      kind: result.kind,
      bytes: result.bytes,
      markedRead: mark?.status,
      folder: "folder" in result ? result.folder : null,
      warning,
      message,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return Response.json({ ok: false, error, message: `✗ Not sent: ${error}` }, { status: 502 });
  }
}
