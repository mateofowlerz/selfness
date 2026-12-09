import type { Extracted } from "./extract";

async function lessWrongRead(postId: string, host: string) {
  const token = process.env.LESSWRONG_LOGIN_TOKEN;
  if (!token) return "skipped";
  const res = await fetch(`https://${host}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `loginToken=${token}` },
    body: JSON.stringify({
      query: "mutation($postId:String,$isRead:Boolean){markAsReadOrUnread(postId:$postId,isRead:$isRead)}",
      variables: { postId, isRead: true },
    }),
  });
  const json = await res.json().catch(() => null);
  return json?.errors?.length ? `error: ${json.errors[0].message}` : "marked";
}

async function substackRead(postId: number) {
  const sid = process.env.SUBSTACK_SID;
  if (!sid) return "skipped";
  const res = await fetch(`https://substack.com/api/v1/posts/${postId}/seen`, {
    method: "POST",
    headers: { cookie: `substack.sid=${sid}`, "content-type": "application/json" },
  });
  return res.ok ? "marked" : `error: ${res.status}`;
}

export async function markRead(doc: Extracted) {
  if (!doc.origin) return undefined;
  try {
    if (doc.origin.site === "lesswrong") return await lessWrongRead(doc.origin.id, doc.origin.host);
    if (doc.origin.site === "substack") return await substackRead(doc.origin.id);
  } catch (err) {
    return `error: ${err instanceof Error ? err.message : String(err)}`;
  }
  return undefined;
}
