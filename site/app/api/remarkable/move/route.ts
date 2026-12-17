import { authorized } from "@/app/lib/remarkable/auth";
import { moveToFolder } from "@/app/lib/remarkable/upload";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: Request) {
  if (!authorized(request)) return Response.json({ ok: false, message: "✗ bad token" }, { status: 401 });
  const { id, folder } = (await request.json().catch(() => ({}))) as { id?: string; folder?: string };
  const name = folder
    ?.replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!id || !name) return Response.json({ ok: false, message: "✗ need id and folder" }, { status: 400 });
  try {
    const moved = await moveToFolder(id, name);
    return Response.json({ ok: true, ...moved, message: `→ ${moved.folder}${moved.created ? " (new folder)" : ""}` });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return Response.json({ ok: false, error, message: `✗ Not moved: ${error}` }, { status: 502 });
  }
}
