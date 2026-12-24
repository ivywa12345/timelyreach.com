// Who may use the owner tools: the reader account with this e-mail, signed in on the site (Google or e-mail link).
// Only the SHA-256 of the lower-case address is kept here because the repository is public.
const ADMIN_EMAIL_SHA256 = "52a49ddcedfc64e422b882c65403447e6a0815111b4c12920885ce74c3cbe1cf";

export function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

// Returns null for the owner, otherwise the error response to send back.
export async function denyUnlessAdmin(request, env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return json(503, { error: "后台还没配置好：缺少 SUPABASE_URL 或 SUPABASE_ANON_KEY" });
  const auth = request.headers.get("authorization") || "";
  if (!/^Bearer \S+$/.test(auth)) return json(401, { error: "请先登录站长账号" });
  let resp;
  try {
    // Supabase checks the token's signature, expiry and that the session still exists.
    resp = await fetch(`${env.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: auth } });
  } catch {
    return json(502, { error: "暂时连不上登录服务，请稍后再试" });
  }
  if (resp.status >= 500 || resp.status === 429) return json(502, { error: "登录服务暂时不可用，请稍后再试" });
  if (!resp.ok) return json(401, { error: "登录已过期，请重新登录" });
  const user = await resp.json().catch(() => null);
  if (!user || !user.email || !user.email_confirmed_at) return json(403, { error: "这个账号不是站长账号" });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(user.email.trim().toLowerCase()));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return hex === ADMIN_EMAIL_SHA256 ? null : json(403, { error: "这个账号不是站长账号" });
}
