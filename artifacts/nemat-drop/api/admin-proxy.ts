// The admin page's only way to the Railway API. The shop and checkout still call
// Railway directly; only admin calls come through here, for two reasons:
//
// 1. The sign-in cookie belongs to the shop's own address (__Host-, HttpOnly,
//    SameSite=Strict). Browsers block or weaken a cookie set by another site.
// 2. Vercel states the visitor's real IP address, which the sign-in lockout
//    counts on. ADMIN_PROXY_SECRET proves to Railway that it came from here.
//
// It holds no access of its own: Railway checks the session on every call.
// The page calls /api/admin-proxy?to=/api/admin/orders (with `to` encoded).
//
// Needs on Vercel: ADMIN_PROXY_SECRET (the same value as on Railway). Reads
// VITE_API_URL, which the project already has.

const ALLOWED_PATHS = /^\/api\/(admin\/[^?#]+|remove-background|lookup\/tcgplayer|intel-report\/restyle)$/;
const PASSED_ON = ["accept", "content-type", "cookie", "origin", "user-agent"];
const PASSED_BACK = ["content-type", "retry-after"];

const refuse = (status: number, error: string) =>
  Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

/** The Railway address to call, or null for anything that isn't an admin path. */
function destination(to: string | null, apiUrl: string): URL | null {
  if (!to?.startsWith("/api/") || !URL.canParse(to, apiUrl)) return null;
  const url = new URL(to, apiUrl);
  return url.origin === new URL(apiUrl).origin && ALLOWED_PATHS.test(url.pathname) ? url : null;
}

export async function forward(request: Request): Promise<Response> {
  const secret = process.env.ADMIN_PROXY_SECRET;
  const apiUrl = process.env.VITE_API_URL;
  if (!secret || !apiUrl) return refuse(503, "Admin access is not set up on this site yet.");
  const url = destination(new URL(request.url, "http://localhost").searchParams.get("to"), apiUrl);
  if (!url) return refuse(404, "Not found");

  const headers = new Headers();
  for (const name of PASSED_ON) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("x-admin-proxy", secret);
  // Set by Vercel itself, over anything the visitor sent.
  headers.set("x-admin-client-ip", request.headers.get("x-real-ip") ?? "unknown");

  let answer: Response;
  try {
    answer = await fetch(url, {
      method: request.method,
      headers,
      body: request.method === "GET" ? undefined : await request.arrayBuffer(),
      redirect: "manual",
      cache: "no-store",
    });
  } catch {
    // Not JSON, like Railway's own 502, so the Health page reads it as "the API is down".
    return new Response("The API didn't answer.", { status: 502, headers: { "Cache-Control": "no-store" } });
  }
  const back = new Headers({ "Cache-Control": "no-store" });
  for (const name of PASSED_BACK) {
    const value = answer.headers.get(name);
    if (value !== null) back.set(name, value);
  }
  for (const cookie of answer.headers.getSetCookie()) back.append("Set-Cookie", cookie);
  return new Response(answer.body, { status: answer.status, headers: back });
}

export const GET = forward;
export const POST = forward;
export const PATCH = forward;
export const DELETE = forward;
