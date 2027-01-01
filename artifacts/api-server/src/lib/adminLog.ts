import type { Request } from "express";
import { callFunction, hash, newToken, ownerEmail, query } from "./adminConfig";

// The sign-in log, the lockout that reads it, and alert emails. Most entries
// are written by the database functions in lib/db/migrations.

const KEEP_LOG_DAYS = 180;
const DEVICE_COOKIE = "__Host-ttd_device";

// Set by our proxy from the address Vercel saw, and only read once the proxy
// has proved itself, so a visitor can't choose it.
export const ipOf = (req: Request) => String(req.headers["x-admin-client-ip"] ?? "unknown");

export function deviceOf(req: Request): string {
  const agent = req.headers["user-agent"] ?? "";
  const first = (names: [RegExp, string][], fallback: string) => names.find(([test]) => test.test(agent))?.[1] ?? fallback;
  const system = first(
    [[/iPhone/, "iPhone"], [/iPad/, "iPad"], [/Android/, "Android"], [/Mac OS X/, "Mac"], [/Windows/, "Windows"], [/Linux/, "Linux"]],
    "Unknown device",
  );
  const browser = first([[/Edg/, "Edge"], [/Firefox|FxiOS/, "Firefox"], [/Chrome|CriOS/, "Chrome"], [/Safari/, "Safari"]], "unknown browser");
  return `${system}, ${browser}`;
}

export function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, value] = part.trim().split("=");
    if (key === name) return value;
  }
  return undefined;
}

/** Recognizes this browser by a random cookie, and hands it one if it has none. */
export function identifyDevice(req: Request) {
  const existing = readCookie(req, DEVICE_COOKIE);
  const id = existing && /^[\w-]{43}$/.test(existing) ? existing : newToken();
  return {
    hash: hash(id),
    cookie: `${DEVICE_COOKIE}=${id}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${400 * 24 * 60 * 60}`,
  };
}

export const recordSignOut = (req: Request, email: string) =>
  query("insert into public.admin_log (event, email, ip, device) values ('signed out', $1, $2, $3)", [email, ipOf(req), deviceOf(req)]);

export async function isLockedOut(req: Request): Promise<boolean> {
  return (await query("select 1 from public.admin_lockouts where ip = $1 and blocked_until > clock_timestamp()", [ipOf(req)])).length > 0;
}

/** Five failures from one address within 15 minutes block it for 15 more. The owner hears at most once an hour. */
export async function recordFailure(req: Request, email: string | null): Promise<void> {
  const justBlocked = await callFunction<boolean>("admin_record_failure", [email, ipOf(req), deviceOf(req)]);
  if (justBlocked) {
    await alertOwner(req, `Repeated failed admin sign-ins${email ? ` for ${email}` : ""}. Blocked for 15 minutes.`);
  }
}

export async function pruneLog(): Promise<void> {
  await query("delete from public.admin_log where at < now() - make_interval(days => $1)", [KEEP_LOG_DAYS]);
  await query("delete from public.admin_lockouts where blocked_until < now() - make_interval(days => $1)", [KEEP_LOG_DAYS]);
}

/** Whether admin emails can go out at all: alerts to the owner, and emailed setup links. */
export const emailConfigured = () => Boolean(process.env.RESEND_API_KEY && process.env.ADMIN_ALERT_FROM);

/** Whether the email was accepted. A mail problem is logged and never throws. */
export async function sendAdminEmail(to: string, subject: string, text: string): Promise<boolean> {
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: process.env.ADMIN_ALERT_FROM, to, subject, text }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.error("[admin] email refused", response.status);
    return response.ok;
  } catch (err) {
    console.error("[admin] email failed", err);
    return false;
  }
}

/** Emails the owner. A mail problem never blocks or undoes the change. */
export async function alertOwner(req: Request, message: string): Promise<void> {
  if (!emailConfigured()) return;
  await sendAdminEmail(
    ownerEmail(),
    "Tommy Top Decker admin security alert",
    `${message}\n\nDevice: ${deviceOf(req)}\nIP address: ${ipOf(req)}\nTime: ${new Date().toUTCString()}\n\nIf you don't recognize this, open the admin page, go to Security and remove that person's passkey.`,
  );
}
