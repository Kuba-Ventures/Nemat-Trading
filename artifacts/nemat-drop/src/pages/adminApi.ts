import { startAuthentication, startRegistration, WebAuthnError } from "@simplewebauthn/browser";

// Talks to the admin API through the site's own /api/admin-proxy, and to the
// device's passkey prompt. Nothing secret is kept here: the session lives in a
// cookie that scripts can't read.

export const SIGNED_OUT_EVENT = "ttd-admin-signed-out";

export class AdminCallError extends Error {
  constructor(message: string, readonly status: number, readonly details: { origin?: string; passwordSignIn?: boolean; emailedSetup?: boolean; confirm?: boolean } = {}) {
    super(message);
  }
}

const send = (path: string, init?: RequestInit) => fetch(`/api/admin-proxy?to=${encodeURIComponent(path)}`, init);

/** For the sign-in and Security calls: GET without a body, POST with one. */
export async function callAdmin<T>(name: string, body?: object): Promise<T> {
  const res = await send(
    `/api/admin/${name}`,
    body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  );
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new AdminCallError(answer.error ?? "The server didn't answer. Try again.", res.status, answer);
  return answer;
}

/**
 * For everything else in the admin. A 401 signs the page out. When the API wants
 * a recent passkey sign-in first, this asks for it and tries once more.
 */
export async function adminFetch(path: string, init?: RequestInit): Promise<Response> {
  let res = await send(path, init);
  if (res.status === 403 && (await res.clone().json().catch(() => ({}))).confirm) {
    try {
      await signInWithPasskey();
    } catch (err) {
      throw new Error(passkeyMessage(err));
    }
    res = await send(path, init);
  }
  if (res.status === 401) window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
  return res;
}

type Options<T> = { id: string; options: T };

export async function signInWithPasskey(): Promise<void> {
  const { id, options } = await callAdmin<Options<Parameters<typeof startAuthentication>[0]["optionsJSON"]>>("login", {});
  await callAdmin("login", { id, response: await startAuthentication({ optionsJSON: options }) });
}

/** With a setup link's token, or without one when already signed in. */
export async function addPasskey(token?: string): Promise<void> {
  const { id, options } = await callAdmin<Options<Parameters<typeof startRegistration>[0]["optionsJSON"]>>("setup", { token });
  await callAdmin("setup", { token, id, response: await startRegistration({ optionsJSON: options }) });
}

/** Runs a change to who can sign in, asking for the passkey again if the last sign-in wasn't recent. */
export async function withConfirmation<T>(change: () => Promise<T>): Promise<T> {
  try {
    return await change();
  } catch (err) {
    if (!(err instanceof AdminCallError && err.details.confirm)) throw err;
    await signInWithPasskey();
    return change();
  }
}

export function passkeyMessage(err: unknown): string {
  if (err instanceof AdminCallError) return err.message;
  if (err instanceof WebAuthnError && err.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") {
    return "This device already has your passkey. Use a different device.";
  }
  if (err instanceof Error && err.name === "NotAllowedError") return "No passkey was used. Try again when you're ready.";
  if (err instanceof TypeError) return "No connection. Try again.";
  return "This browser could not use a passkey. Try an up-to-date Safari, Chrome or Edge.";
}
