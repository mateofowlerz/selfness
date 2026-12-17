import { timingSafeEqual } from "node:crypto";

export function authorized(request: Request) {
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
