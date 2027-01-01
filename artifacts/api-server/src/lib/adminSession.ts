import type { Request } from "express";
import { AdminError, adminOrigin, allowedEmails, callFunction, hash, newToken, passwordSignInOn, query } from "./adminConfig";
import { alertOwner, deviceOf, identifyDevice, ipOf, pruneLog, readCookie } from "./adminLog";

// Sessions live in the database, so they can be ended at once. The browser
// holds a random token and the database holds only its hash.

const COOKIE = "__Host-ttd_admin";
const MAX_AGE_SECONDS = 12 * 60 * 60;

/** passkeyId is null for a password sign-in, which can never change who has access. */
export type Session = { tokenHash: string; email: string; passkeyId: string | null; recent: boolean };
export type PasskeySession = Session & { passkeyId: string };

const cookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
export const clearedSessionCookie = () => cookie("", 0);

const tokenHashOf = (req: Request) => {
  const token = readCookie(req, COOKIE);
  return token && /^[\w-]{43}$/.test(token) ? hash(token) : null;
};

export async function endSession(req: Request): Promise<void> {
  await query("delete from public.admin_sessions where token_hash = $1", [tokenHashOf(req)]);
}

/**
 * Starts a session and returns its cookies. Any session this browser already
 * had ends. Null when the passkey was removed or copied in the meantime.
 */
export async function startSession(req: Request, email: string, passkey: { id: string; counter: number | null } | null): Promise<string[] | null> {
  const token = newToken();
  const device = identifyDevice(req);
  const seen = await callFunction<"new" | "known" | null>("admin_start_session", [
    hash(token), tokenHashOf(req), email, passkey?.id ?? null, passkey?.counter ?? null, ipOf(req), deviceOf(req), device.hash,
  ]);
  if (!seen) return null;
  if (seen === "new") {
    await alertOwner(req, `${email} signed in to the admin page on a new device${passkey ? "" : ", with the password"}.`);
  }
  await pruneLog();
  return [cookie(token, MAX_AGE_SECONDS), device.cookie];
}

/**
 * The signed-in admin. Ends after 12 hours, 30 idle minutes, or when they leave
 * the allowed list. Background checks pass extend: false, so a page left open
 * still times out.
 */
export async function requireSession(req: Request, { extend = true } = {}): Promise<Session> {
  const tokenHash = tokenHashOf(req);
  // Marking the session as used and checking it are one step.
  const [session] = tokenHash
    ? await query<{ email: string; passkey_id: string | null; recent: boolean }>(
        `update public.admin_sessions set last_seen_at = case when $2::boolean then clock_timestamp() else last_seen_at end
         where token_hash = $1 and expires_at > clock_timestamp() and last_seen_at > clock_timestamp() - interval '30 minutes'
         returning email, passkey_id, created_at > clock_timestamp() - interval '10 minutes' as recent`,
        [tokenHash, extend],
      )
    : [];
  const stillAllowed = session && allowedEmails().includes(session.email) && (session.passkey_id !== null || passwordSignInOn());
  if (!stillAllowed) {
    // The page needs these to show the right sign-in card on the right address.
    throw new AdminError("Sign in first.", 401, { origin: adminOrigin(), passwordSignIn: passwordSignInOn() });
  }
  return { tokenHash: tokenHash!, email: session.email, passkeyId: session.passkey_id, recent: session.recent };
}

/**
 * For publishing, deleting, bulk changes and the full email list. Tag scripts
 * on the shop's public pages share this address, so an open session alone isn't
 * enough. Password sessions are let through only so the admin keeps working
 * during the switch.
 */
export async function requireConfirmedSession(req: Request): Promise<void> {
  const session = await requireSession(req);
  if (session.passkeyId !== null && !session.recent) throw new AdminError("Confirm it's you first.", 403, { confirm: true });
}

/** For the Security page. A shared password never opens it. */
export async function requirePasskeySession(req: Request): Promise<PasskeySession> {
  const session = await requireSession(req);
  if (session.passkeyId === null) throw new AdminError("Sign in with a passkey to use Security.", 403);
  return session as PasskeySession;
}

/** For changes to who can get in: a stolen open session isn't enough. */
export async function requireRecentPasskeySession(req: Request): Promise<PasskeySession> {
  const session = await requirePasskeySession(req);
  if (!session.recent) throw new AdminError("Confirm it's you first.", 403, { confirm: true });
  return session;
}
