import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";

// Settings and small helpers shared by the admin sign-in code.

const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** Who may sign in to /admin (ADMIN_ALLOWED_EMAIL_ADDRESSES, comma separated). Nobody when unset. */
export const allowedEmails = () =>
  (process.env.ADMIN_ALLOWED_EMAIL_ADDRESSES ?? "").split(",").map(normalizeEmail).filter(Boolean);
/** The one person who can create setup links and remove other people's passkeys. */
export const ownerEmail = () => normalizeEmail(process.env.ADMIN_OWNER_EMAIL ?? "");

/**
 * The single web address the admin works on. A passkey is tied to its address
 * forever: changing this means everyone sets up again.
 */
export const adminOrigin = () => process.env.ADMIN_ORIGIN ?? "";

/** Password sign-in is a temporary fallback while people move to passkeys. Off unless switched on. */
export const passwordSignInOn = () => process.env.ADMIN_PASSWORD_SIGN_IN === "1" && !!process.env.ADMIN_PASSWORD;

/**
 * The domain passkeys belong to (ADMIN_RP_ID): the shop's domain without www, so
 * the admin could later move to a subdomain without new passkeys. Permanent.
 */
export const passkeyDomain = () => process.env.ADMIN_RP_ID ?? "";

const proxySecret = () => process.env.ADMIN_PROXY_SECRET ?? "";

function validOrigin(): boolean {
  if (!URL.canParse(adminOrigin())) return false;
  const url = new URL(adminOrigin());
  return url.origin === adminOrigin() && (url.protocol === "https:" || url.hostname === "localhost");
}

/** The admin's own host or a parent of it, never a whole hosting provider. */
function validPasskeyDomain(): boolean {
  const host = new URL(adminOrigin()).hostname;
  const domain = passkeyDomain();
  if (domain === host) return true;
  const shared = /(^|\.)(vercel\.app|railway\.app)$/;
  return domain.includes(".") && host.endsWith(`.${domain}`) && !shared.test(domain);
}

/** Nobody can sign in unless every setting is present. */
export const adminConfigured = () =>
  validOrigin() && validPasskeyDomain() && proxySecret().length >= 32 && !!ownerEmail() && allowedEmails().includes(ownerEmail());

export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");
export const safeEqual = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

/** One query against the shop's database. Loaded on first use, so unit tests need no database. */
export async function query<Row = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<Row[]> {
  const { pool } = await import("@workspace/db");
  return (await pool.query(sql, values)).rows as Row[];
}

/** Runs one of the admin_* database functions and returns its answer. */
export async function callFunction<Answer>(name: string, args: unknown[]): Promise<Answer> {
  const [row] = await query<{ answer: Answer }>(`select public.${name}(${args.map((_, i) => `$${i + 1}`).join(", ")}) as answer`, args);
  return row.answer;
}

/** Carries a message that is safe to show to the person signing in. */
export class AdminError extends Error {
  constructor(message: string, readonly status: number, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

/** Answers a failed admin request. Anything unexpected stays in the server log. */
export function sendAdminError(res: Response, err: unknown): void {
  res.setHeader("Cache-Control", "no-store");
  if (err instanceof AdminError) {
    res.status(err.status).json({ error: err.message, ...err.extra });
    return;
  }
  console.error("[admin]", err);
  res.status(500).json({ error: "Something went wrong. Try again." });
}

/**
 * The admin page reaches this API only through the storefront's own
 * /api/admin-proxy (artifacts/nemat-drop/api/admin-proxy.ts), which proves
 * itself with a shared secret. That keeps the session cookie on the shop's own
 * address and makes the visitor's IP address trustworthy. Calls made straight
 * to Railway are refused, even with a valid session cookie. Changes must also
 * come from our own page, which the browser states in the Origin header.
 */
export function checkSource(req: Request): void {
  const proof = req.headers["x-admin-proxy"];
  if (typeof proof !== "string") throw new AdminError("Unauthorized", 401);
  if (!adminConfigured() || !safeEqual(proof, proxySecret())) {
    throw new AdminError("Admin access is not set up on this site yet.", 503);
  }
  if (!["GET", "HEAD"].includes(req.method) && req.headers.origin !== adminOrigin()) {
    throw new AdminError("Open the admin page and try again.", 403);
  }
}
