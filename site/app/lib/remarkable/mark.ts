import type { Extracted } from "./extract";

export type MarkResult = { site: "LessWrong" | "Substack"; status: "marked" | "login expired" | "no login" | "failed" };

async function lessWrongGraphql(host: string, token: string, query: string, variables = {}) {
  const res = await fetch(`https://${host}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `loginToken=${token}` },
    body: JSON.stringify({ query, variables }),
  });
  return res.json().catch(() => null);
}

async function lessWrongRead(postId: string, host: string): Promise<MarkResult["status"]> {
  const token = process.env.LESSWRONG_LOGIN_TOKEN;
  if (!token) return "no login";
  const me = await lessWrongGraphql(host, token, "{currentUser{_id}}");
  if (!me?.data?.currentUser?._id) return "login expired";
  const json = await lessWrongGraphql(
    host,
    token,
    "mutation($postId:String,$isRead:Boolean){markAsReadOrUnread(postId:$postId,isRead:$isRead)}",
    { postId, isRead: true },
  );
  return json?.data?.markAsReadOrUnread && !json?.errors?.length ? "marked" : "failed";
}

async function substackRead(postId: number): Promise<MarkResult["status"]> {
  const sid = process.env.SUBSTACK_SID;
  if (!sid) return "no login";
  const cookie = `substack.sid=${sid}`;
  const me = await fetch("https://substack.com/api/v1/user/profile/self", { headers: { cookie } });
  if (me.status === 401 || me.status === 403) return "login expired";
  const res = await fetch(`https://substack.com/api/v1/posts/${postId}/seen`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
  });
  return res.ok ? "marked" : "failed";
}

export async function markRead(doc: Extracted): Promise<MarkResult | undefined> {
  const origin = doc.origin;
  if (!origin) return undefined;
  const site = origin.site === "lesswrong" ? "LessWrong" : "Substack";
  try {
    const status =
      origin.site === "lesswrong" ? await lessWrongRead(origin.id, origin.host) : await substackRead(origin.id);
    return { site, status };
  } catch {
    return { site, status: "failed" };
  }
}
