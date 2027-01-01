import { Router, type Request, type RequestHandler, type Response } from "express";
import { AdminError, checkSource, ownerEmail, sendAdminError } from "../lib/adminConfig";
import { ipOf, recordSignOut } from "../lib/adminLog";
import { createSetupLink, emailSetupLink, login, loginOptions, passwordLogin, removePasskey, securityOverview, setup, setupOptions } from "../lib/adminPasskeys";
import { clearedSessionCookie, endSession, requireSession } from "../lib/adminSession";
import { createRateLimiter } from "../lib/rate-limit";

// Signing in and out of /admin, setting up passkeys, and the Security page.

const router = Router();

/** Checks where the call came from, then answers with the result or a safe error. */
const answer = (run: (req: Request, res: Response) => Promise<unknown>): RequestHandler => async (req, res) => {
  try {
    checkSource(req);
    if (req.method === "POST" && !req.is("application/json")) throw new AdminError("Send JSON.", 415);
    const body = await run(req, res);
    res.setHeader("Cache-Control", "no-store");
    res.json(body);
  } catch (err) {
    sendAdminError(res, err);
  }
};
const signedIn = (res: Response, cookies: string[]) => {
  if (cookies.length) res.setHeader("Set-Cookie", cookies);
  return { ok: true };
};

// 200 while signed in. The page calls it during use, so only a page left alone times out.
router.get("/admin/session", answer(async (req) => {
  const { email, passkeyId } = await requireSession(req);
  return { email, isOwner: email === ownerEmail(), withPasskey: passkeyId !== null };
}));

// {} returns a one-time challenge; { id, response } checks the passkey's answer and signs in.
router.post("/admin/login", answer(async (req, res) => {
  const { id, response } = req.body;
  return response === undefined ? loginOptions(req) : signedIn(res, await login(req, id, response));
}));

// On top of the lockout in the database: guesses sent all at once are counted here before any is checked.
const passwordLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10, key: ipOf });
const sourceFirst: RequestHandler = (req, res, next) => {
  try {
    checkSource(req);
  } catch (err) {
    sendAdminError(res, err);
    return;
  }
  next();
};
router.post("/admin/login/password", sourceFirst, passwordLimiter, answer(async (req, res) =>
  signedIn(res, await passwordLogin(req, req.body.email, req.body.password))));

router.post("/admin/logout", answer(async (req, res) => {
  const session = await requireSession(req).catch((err) => {
    if (err instanceof AdminError) return null;
    throw err;
  });
  await endSession(req);
  if (session) await recordSignOut(req, session.email);
  return signedIn(res, [clearedSessionCookie()]);
}));

// Adds a passkey, for a setup link's { token } or for someone already signed in.
// Without a response it returns a one-time challenge; with { id, response } it saves.
router.post("/admin/setup", answer(async (req, res) => {
  const { token, id, response } = req.body;
  return response === undefined ? setupOptions(req, token) : signedIn(res, await setup(req, token, id, response));
}));

// Emails a first setup link. The answer is the same, and just as fast, whoever's
// address it is: the work happens after it, and problems go to the server log.
const emailLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 5, key: ipOf });
router.post("/admin/setup/email", sourceFirst, emailLimiter, answer(async (req) => {
  const { email } = req.body;
  setImmediate(() => void emailSetupLink(req, email).catch((err) => console.error("[admin]", err)));
  return { ok: true };
}));

// Who has passkeys, plus the log for the owner.
router.get("/admin/security", answer((req) => securityOverview(req)));
router.post("/admin/security", answer(async (req) => {
  const { action, email, passkey } = req.body;
  if (action === "link" || action === "reset") return createSetupLink(req, email, action === "reset");
  if (action !== "remove") throw new AdminError("Unknown action.", 400);
  await removePasskey(req, passkey);
  return { ok: true };
}));

export default router;
