import { webcrypto } from "node:crypto";
import type { Request } from "express";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { AdminError, adminOrigin, allowedEmails, callFunction, hash, newToken, ownerEmail, passkeyDomain, passwordSignInOn, query } from "./adminConfig";
import { checkAdminPassword } from "./adminAuth";
import { alertOwner, deviceOf, emailConfigured, ipOf, isLockedOut, recordFailure, sendAdminEmail } from "./adminLog";
import { endDisallowedSessions, requirePasskeySession, requireRecentPasskeySession, startSession, type Session } from "./adminSession";

// Passkey sign-in and setup. Every check requires the person's face,
// fingerprint or PIN, on our exact address, against a one-time challenge.

// Railway runs Node 18, which has Web Crypto but not as a global.
if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto });

const MAX_OPEN_CHALLENGES = 30;
const FAILED = "That passkey did not work. Try again, or ask the site owner for a new setup link.";
const LINK_GONE = "This setup link has expired or was already used. Ask for a new one.";

// After the #, so the token never reaches server logs.
const setupAddress = (token: string) => `${adminOrigin()}/admin/setup#${token}`;

type PasskeyRow = {
  id: string;
  email: string;
  public_key: string;
  counter: string | number;
  transports: string[];
  label: string;
  created_at: string;
  last_used_at: string | null;
};

const findPasskey = async (id: unknown) =>
  (await query<PasskeyRow>("select * from public.admin_passkeys where id = $1", [String(id)]))[0];

async function refuseIfLockedOut(req: Request) {
  if (await isLockedOut(req)) throw new AdminError("Too many failed tries. Wait 15 minutes, then try again.", 429);
}

async function saveChallenge(req: Request, challenge: string, purpose: string): Promise<string> {
  await query("delete from public.admin_challenges where expires_at < clock_timestamp()");
  const id = newToken();
  const saved = await query(
    `insert into public.admin_challenges (id, challenge, purpose, ip)
     select $1, $2, $3, $4 where (select count(*) from public.admin_challenges where ip = $4) < $5 returning id`,
    [id, challenge, purpose, ipOf(req), MAX_OPEN_CHALLENGES],
  );
  if (!saved.length) throw new AdminError("Too many tries. Wait a few minutes.", 429);
  return id;
}

/** Deleting and reading are one step, so each challenge works once. */
async function takeChallenge(id: unknown, purpose: string): Promise<string> {
  const [row] = await query<{ challenge: string }>(
    "delete from public.admin_challenges where id = $1 and purpose = $2 and expires_at > clock_timestamp() returning challenge",
    [String(id), purpose],
  );
  if (!row) throw new AdminError("That took too long. Try again.", 400);
  return row.challenge;
}

// ---- Signing in ----

export async function loginOptions(req: Request) {
  await refuseIfLockedOut(req);
  const options = await generateAuthenticationOptions({ rpID: passkeyDomain(), userVerification: "required" });
  return { id: await saveChallenge(req, options.challenge, "login"), options };
}

export async function login(req: Request, id: unknown, input: unknown): Promise<string[]> {
  await refuseIfLockedOut(req);
  const expectedChallenge = await takeChallenge(id, "login");
  const response = input as AuthenticationResponseJSON;
  const passkey = await findPasskey(response?.id);
  const counter = passkey && allowedEmails().includes(passkey.email) ? await checkLogin(response, expectedChallenge, passkey) : null;
  const cookies = counter === null ? null : await startSession(req, passkey.email, { id: passkey.id, counter });
  if (!cookies) {
    await recordFailure(req, passkey?.email ?? null);
    throw new AdminError(FAILED, 401);
  }
  return cookies;
}

async function checkLogin(response: AuthenticationResponseJSON, expectedChallenge: string, passkey: PasskeyRow) {
  try {
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: adminOrigin(),
      expectedRPID: passkeyDomain(),
      requireUserVerification: true,
      credential: {
        id: passkey.id,
        publicKey: new Uint8Array(Buffer.from(passkey.public_key, "base64url")),
        counter: Number(passkey.counter),
      },
    });
    return result.verified ? result.authenticationInfo.newCounter : null;
  } catch {
    return null;
  }
}

/** The temporary fallback (ADMIN_PASSWORD_SIGN_IN=1). Its session can't open Security. */
export async function passwordLogin(req: Request, email: unknown, password: unknown): Promise<string[]> {
  if (!passwordSignInOn()) throw new AdminError("Password sign-in is off. Use your passkey.", 403);
  await refuseIfLockedOut(req);
  const address = String(email ?? "").trim().toLowerCase();
  // Check both every time, and answer the same way, so a guess can't learn which was wrong.
  const emailAllowed = allowedEmails().includes(address);
  const passwordCorrect = checkAdminPassword(password);
  if (!emailAllowed || !passwordCorrect) {
    await recordFailure(req, emailAllowed ? address : null);
    throw new AdminError("That email and password did not work. Please check both and try again.", 401);
  }
  return (await startSession(req, address, null))!;
}

// ---- Setting up a passkey ----

/** Who is adding a passkey: the holder of a setup link, or someone who just signed in with one. */
async function whoIsSettingUp(req: Request, token: unknown): Promise<{ email: string; purpose: string; linkHash: string | null }> {
  if (token === undefined) {
    const session = await requireRecentPasskeySession(req);
    return { email: session.email, purpose: session.tokenHash, linkHash: null };
  }
  await refuseIfLockedOut(req);
  const linkHash = hash(String(token));
  const [link] = await query<{ email: string }>(
    "select email from public.admin_setup_links where token_hash = $1 and expires_at > clock_timestamp()",
    [linkHash],
  );
  if (!link || !allowedEmails().includes(link.email)) {
    // Ended for good, so adding the person back later doesn't revive it.
    if (link) await query("delete from public.admin_setup_links where token_hash = $1", [linkHash]);
    await recordFailure(req, null);
    throw new AdminError(LINK_GONE, 401);
  }
  return { email: link.email, purpose: linkHash, linkHash };
}

export async function setupOptions(req: Request, token: unknown) {
  const { email, purpose } = await whoIsSettingUp(req, token);
  const existing = await query<PasskeyRow>("select id, transports from public.admin_passkeys where email = $1", [email]);
  const options = await generateRegistrationOptions({
    rpName: "Tommy Top Decker admin",
    rpID: passkeyDomain(),
    userName: email,
    userDisplayName: email,
    // No userID: the library makes a random one, because it must hold nothing about the person.
    attestationType: "none",
    excludeCredentials: existing.map(({ id, transports }) => ({ id, transports: transports as AuthenticatorTransportFuture[] })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  return { id: await saveChallenge(req, options.challenge, purpose), email, options };
}

/** Returns the new session's cookies, or none when the person was already signed in. */
export async function setup(req: Request, token: unknown, id: unknown, input: unknown): Promise<string[]> {
  const { email, purpose, linkHash } = await whoIsSettingUp(req, token);
  const expectedChallenge = await takeChallenge(id, purpose);
  const result = await verifyRegistrationResponse({
    response: input as RegistrationResponseJSON,
    expectedChallenge,
    expectedOrigin: adminOrigin(),
    expectedRPID: passkeyDomain(),
    requireUserVerification: true,
  }).catch(() => null);
  if (!result?.verified) throw new AdminError("That passkey could not be saved. Try again.", 400);

  // Spends the link (or rechecks the session) and saves the passkey in one step.
  const { credential, aaguid } = result.registrationInfo;
  const saved = await callFunction<boolean>("admin_add_passkey", [
    credential.id,
    email,
    Buffer.from(credential.publicKey).toString("base64url"),
    credential.counter,
    credential.transports ?? [],
    `${PASSKEY_APPS[aaguid] ?? "Passkey"}, added on ${deviceOf(req)}`,
    linkHash,
    linkHash ? null : purpose,
    allowedEmails(),
    ipOf(req),
    deviceOf(req),
  ]);
  if (!saved) throw new AdminError("This setup link or sign-in is no longer valid. Ask the site owner for a new link.", 401);
  await alertOwner(req, `A passkey was added for ${email}.`);
  if (!linkHash) return [];
  const cookies = await startSession(req, email, { id: credential.id, counter: null });
  if (!cookies) throw new AdminError(LINK_GONE, 401);
  return cookies;
}

/**
 * Emails someone on the allowed list a link for their first passkey. Nothing
 * here may reach the person asking, so they can't learn who is on the list.
 */
export async function emailSetupLink(req: Request, input: unknown): Promise<void> {
  const email = String(input ?? "").trim().toLowerCase();
  if (!emailConfigured() || !allowedEmails().includes(email)) return;
  const token = newToken();
  const entry = await callFunction<string | number | null>("admin_email_setup_link", [email, hash(token), ownerEmail(), ipOf(req), deviceOf(req)]);
  if (entry === null) return;
  const sent = await sendAdminEmail(
    email,
    "Set up your Tommy Top Decker admin passkey",
    `Open this link on the device you want to sign in with:\n\n${setupAddress(token)}\n\nIt works once, for 15 minutes. Your device will ask for your face, fingerprint or PIN.\n\nIf you didn't ask for this, ignore this email and don't forward it. Nothing changes unless the link is used.`,
  );
  if (sent) return;
  // Nobody has the link, so let them ask again straight away.
  await query("delete from public.admin_setup_links where token_hash = $1", [hash(token)]);
  await query("update public.admin_log set event = 'setup link email failed' where id = $1", [entry]);
}

// Where the passkey is kept, when the device says.
const PASSKEY_APPS: Record<string, string> = {
  "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "iCloud Keychain",
  "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Password Manager",
  "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
  "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
  "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
};

// ---- The Security page ----

type LinkRow = { email: string; expires_at: string };
const isOwner = (session: Session) => session.email === ownerEmail();
function requireOwner(session: Session) {
  if (!isOwner(session)) throw new AdminError("Only the site owner can do that.", 403);
}

/**
 * The owner sees everyone and the log, including people no longer allowed whose
 * passkeys would work again if they were added back. Everyone else sees only
 * their own passkeys.
 */
export async function securityOverview(req: Request) {
  const session = await requirePasskeySession(req);
  const owner = isOwner(session);
  if (owner) await endDisallowedSessions();
  // Failures are listed apart, so junk tries can't push real events out of view.
  const recentEvents = (filter: string, limit: number) =>
    query(`select at, event, email, ip, device, new_device as "newDevice" from public.admin_log where ${filter} order by at desc, id desc limit ${limit}`);
  const [passkeys, links, log, failures] = await Promise.all([
    query<PasskeyRow>("select * from public.admin_passkeys where $1::boolean or email = $2 order by created_at", [owner, session.email]),
    owner ? query<LinkRow>("select email, expires_at from public.admin_setup_links where expires_at > clock_timestamp()") : ([] as LinkRow[]),
    owner ? recentEvents("event not in ('sign-in failed', 'locked out')", 50) : [],
    owner ? recentEvents("event in ('sign-in failed', 'locked out')", 20) : [],
  ]);
  const allowed = owner ? allowedEmails() : [session.email];
  const emails = [...new Set([...allowed, ...passkeys.map((passkey) => passkey.email)])];
  return {
    isOwner: owner,
    alertsOn: emailConfigured(),
    people: emails.map((email) => ({
      email,
      isOwner: email === ownerEmail(),
      allowed: allowed.includes(email),
      linkExpiresAt: links.find((link) => link.email === email)?.expires_at ?? null,
      passkeys: passkeys
        .filter((passkey) => passkey.email === email)
        .map(({ id, label, created_at, last_used_at }) => ({
          id,
          label,
          createdAt: created_at,
          lastUsedAt: last_used_at,
          current: id === session.passkeyId,
        })),
    })),
    log,
    failures,
  };
}

/** Makes a one-time setup link. With reset, the person's passkeys and sessions end in the same step. */
export async function createSetupLink(req: Request, input: unknown, reset: boolean) {
  const session = await requireRecentPasskeySession(req);
  requireOwner(session);
  const email = String(input);
  if (!allowedEmails().includes(email)) throw new AdminError("That email is not on the allowed list.", 400);
  if (reset && email === session.email) throw new AdminError("You can't reset yourself. Add a new passkey, then remove the old one.", 400);
  const token = newToken();
  const made = await callFunction<boolean>("admin_create_setup_link", [email, hash(token), reset, session.tokenHash, ownerEmail(), ipOf(req), deviceOf(req)]);
  if (!made) throw new AdminError("Your sign-in ended. Sign in again.", 401);
  await alertOwner(req, `${reset ? "Admin access was reset and a" : "A"} setup link was created for ${email}.`);
  return { link: setupAddress(token) };
}

export async function removePasskey(req: Request, input: unknown): Promise<void> {
  const session = await requireRecentPasskeySession(req);
  const passkey = await findPasskey(input);
  // Someone else's passkey looks the same as a missing one to everyone but the owner.
  if (!passkey || (passkey.email !== session.email && !isOwner(session))) throw new AdminError("That passkey is already gone.", 404);
  if (passkey.id === session.passkeyId) throw new AdminError("You signed in with this passkey. Sign in with another one to remove it.", 400);
  const removed = await callFunction<boolean>("admin_remove_passkey", [
    passkey.id, passkey.email, session.tokenHash, allowedEmails(), ownerEmail(), ipOf(req), deviceOf(req),
  ]);
  if (!removed) throw new AdminError("That passkey is already gone, or your sign-in ended.", 409);
  await alertOwner(req, `A passkey was removed for ${passkey.email}.`);
}
