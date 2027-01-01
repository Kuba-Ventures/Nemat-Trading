import type { NextFunction, Request, Response } from "express";
import { checkSource, safeEqual, sendAdminError } from "./adminConfig";
import { requireConfirmedSession, requireSession } from "./adminSession";

// Guards every admin route. People sign in with a passkey (adminPasskeys.ts) and
// hold a database session (adminSession.ts); their calls come through the
// storefront's proxy. Machines can use the raw ADMIN_SECRET, but only while
// ADMIN_ACCEPT_LEGACY_KEY=1. Agents use their own narrower key (agentKey.ts).

/** The raw ADMIN_SECRET, accepted only while ADMIN_ACCEPT_LEGACY_KEY=1. Off by default. */
export function isMachineKey(key: unknown): boolean {
  const secret = process.env.ADMIN_SECRET;
  return process.env.ADMIN_ACCEPT_LEGACY_KEY === "1" && !!secret && typeof key === "string" && safeEqual(key, secret);
}

const guard = (check: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!isMachineKey(req.headers["x-admin-key"])) {
    try {
      checkSource(req);
      await check(req);
    } catch (err) {
      sendAdminError(res, err);
      return;
    }
  }
  next();
};

export const requireAdmin = guard(requireSession);
/** For publishing, deleting, bulk changes and the full email list: also needs a passkey used in the last 10 minutes. */
export const requireConfirmedAdmin = guard(requireConfirmedSession);
/** For what an open page polls by itself: checks the session without keeping it alive. */
export const requireAdminInBackground = guard((req) => requireSession(req, { extend: false }));

/** Timing-safe password check against ADMIN_PASSWORD; false when it's unset. */
export function checkAdminPassword(password: unknown): boolean {
  const want = process.env.ADMIN_PASSWORD;
  return !!want && typeof password === "string" && safeEqual(password, want);
}
