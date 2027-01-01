import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { addPasskey, AdminCallError, callAdmin, passkeyMessage, SIGNED_OUT_EVENT, signInWithPasskey } from "./adminApi";

// Getting into the admin: the sign-in card, the one-time setup card, and the
// idle timer. The console only mounts once the API has confirmed the session.

export type AdminSession = { email: string; isOwner: boolean; withPasskey: boolean };

type State =
  | { view: "loading" }
  | { view: "signed-out"; notice?: string; passwordSignIn: boolean; emailedSetup: boolean }
  | { view: "error"; message: string }
  | { view: "ready"; session: AdminSession };

const IDLE_MS = 30 * 60 * 1000;
const PING_MS = 5 * 60 * 1000;
const ENDED = "You were signed out. Sign in again to continue.";

const mainButton = "min-h-[48px] w-full rounded-[10px] bg-cyan-400 px-5 py-3 text-lg font-semibold text-[#041417] transition-colors hover:bg-cyan-300 focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-400 disabled:opacity-60";
const quietButton = "min-h-[44px] w-full text-sm text-[#b1b4ba] underline underline-offset-4 transition-colors hover:text-white disabled:opacity-60";
const field = "mt-2 mb-5 block min-h-[48px] w-full rounded-[10px] border-[1.5px] border-[#50545b] bg-[#0b0c0d] px-4 py-3 text-lg text-[#f0f0f0] focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cyan-400";

export function AdminDoor({ children }: { children: (session: AdminSession, signOut: () => void) => ReactNode }) {
  const [state, setState] = useState<State>({ view: "loading" });

  const load = useCallback(async (notice?: string) => {
    try {
      setState({ view: "ready", session: await callAdmin<AdminSession>("session") });
    } catch (err) {
      if (!(err instanceof AdminCallError)) return setState({ view: "error", message: "No connection. Try again." });
      const { origin, passwordSignIn = false, emailedSetup = false } = err.details;
      // Passkeys only work on one address, so move there from any other.
      if (origin && origin !== window.location.origin) window.location.replace(origin + window.location.pathname + window.location.search);
      else if (err.status === 401) setState({ view: "signed-out", notice, passwordSignIn, emailedSetup });
      else setState({ view: "error", message: err.message });
    }
  }, []);
  useEffect(() => void load(), [load]);

  // Clears the page after 30 idle minutes, and keeps the session alive while in use.
  const signedIn = state.view === "ready";
  useEffect(() => {
    if (!signedIn) return;
    let lastUsed = Date.now();
    let lastPing = Date.now();
    const end = () => {
      setState({ view: "loading" });
      void load(ENDED);
    };
    const idle = () => Date.now() - lastUsed > IDLE_MS;
    const used = () => {
      if (idle()) return end();
      lastUsed = Date.now();
      if (lastUsed - lastPing <= PING_MS) return;
      lastPing = lastUsed;
      callAdmin("session").catch((err) => err instanceof AdminCallError && err.status === 401 && end());
    };
    const timer = window.setInterval(() => idle() && end(), 15_000);
    const events = ["pointerdown", "keydown", "scroll"];
    events.forEach((name) => window.addEventListener(name, used, { passive: true }));
    window.addEventListener(SIGNED_OUT_EVENT, end);
    return () => {
      window.clearInterval(timer);
      events.forEach((name) => window.removeEventListener(name, used));
      window.removeEventListener(SIGNED_OUT_EVENT, end);
    };
  }, [signedIn, load]);

  const signOut = async () => {
    try {
      await callAdmin("logout", {});
      await load();
    } catch {
      setState({ view: "error", message: "You are still signed in, because sign-out did not go through. Try again." });
    }
  };

  if (state.view === "ready") return <>{children(state.session, signOut)}</>;
  if (state.view === "signed-out") return <SignIn notice={state.notice} passwordSignIn={state.passwordSignIn} emailedSetup={state.emailedSetup} onSignedIn={load} />;
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[#080808] px-5 text-center text-[#b1b4ba]">
      {state.view === "loading" ? <p role="status">Loading...</p> : (
        <>
          <p role="alert">{state.message}</p>
          <button type="button" onClick={() => void load()} className="text-sm text-cyan-400 hover:text-cyan-300">Try again</button>
        </>
      )}
    </main>
  );
}

// Same card as every other site's admin login; only the logo, colors and font are ours.
function Card({ title, subtitle, error, footnote, children }: { title: string; subtitle: string; error?: string; footnote: string; children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-[#080808] px-5 py-12 text-base text-[#b1b4ba]">
      <div className="w-full max-w-[420px] rounded-[18px] border border-[#2a2c30] bg-[#131416] px-6 py-8 sm:px-8 sm:py-10">
        <div className="text-center">
          <img src="/logo-mark.svg" alt="Tommy Top Decker logo" className="mx-auto block h-14 w-auto" />
          <h1 className="mt-4 text-3xl font-bold tracking-[-0.01em] text-[#f0f0f0]">{title}</h1>
          <p className="mt-2">{subtitle}</p>
        </div>
        {error && (
          <p role="alert" className="mt-6 rounded-[10px] border-2 border-[#7f3030] bg-[#2a1414] px-4 py-3 font-medium text-red-300">{error}</p>
        )}
        <div className="mt-7">{children}</div>
        <p className="mt-6 text-center text-sm">{footnote}</p>
      </div>
    </main>
  );
}

function SignIn({ notice, passwordSignIn, emailedSetup, onSignedIn }: { notice?: string; passwordSignIn: boolean; emailedSetup: boolean; onSignedIn: () => Promise<void> }) {
  const [error, setError] = useState(notice ?? "");
  const [busy, setBusy] = useState(false);
  const [other, setOther] = useState<"password" | "first-time" | null>(null);
  const [asked, setAsked] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  async function submit(signIn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await signIn();
      await onSignedIn();
    } catch (err) {
      setError(passkeyMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const submitPassword = (e: FormEvent) => {
    e.preventDefault();
    void submit(() => callAdmin("login/password", { email, password }));
  };

  async function askForLink(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await callAdmin("setup/email", { email });
      setAsked(true);
    } catch (err) {
      setError(passkeyMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (other === "first-time") {
    const back = (
      <button type="button" onClick={() => { setOther(null); setAsked(false); setError(""); }} className={`mt-3 ${quietButton}`}>Back to sign in</button>
    );
    if (asked) {
      return (
        <Card title="Check your email" subtitle="If you're on the team and don't have a passkey yet, a setup link is on its way." footnote="The link works once, for 15 minutes. Already have a working link? Use that one. Lost your devices? Ask the site owner.">
          {back}
        </Card>
      );
    }
    return (
      <Card title="Set up your passkey" subtitle="We'll email you a setup link." error={error} footnote="Open the link on the device you want to sign in with.">
        <form onSubmit={askForLink}>
          <label htmlFor="setup-email" className="block font-semibold text-[#f0f0f0]">Your email</label>
          <input id="setup-email" type="email" autoComplete="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} className={field} />
          <button type="submit" disabled={busy} className={mainButton}>{busy ? "Sending..." : "Email me a setup link"}</button>
        </form>
        {back}
      </Card>
    );
  }

  return (
    <Card title="Admin sign in" subtitle="Tommy Top Decker team only" error={error} footnote="Uses your face, fingerprint or device PIN.">
      <button type="button" disabled={busy} onClick={() => void submit(signInWithPasskey)} className={mainButton}>
        {busy ? "Checking..." : "Sign in with a passkey"}
      </button>
      {emailedSetup && (
        <button type="button" onClick={() => { setOther("first-time"); setError(""); }} className={`mt-3 ${quietButton}`}>First time here? Set up your passkey</button>
      )}
      {passwordSignIn && other !== "password" && (
        <button type="button" onClick={() => setOther("password")} className={emailedSetup ? quietButton : `mt-3 ${quietButton}`}>Use the password instead</button>
      )}
      {passwordSignIn && other === "password" && (
        <form onSubmit={submitPassword} className="mt-7 border-t border-[#2a2c30] pt-6">
          <label htmlFor="admin-email" className="block font-semibold text-[#f0f0f0]">Work email</label>
          <input id="admin-email" type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} className={field} />
          <label htmlFor="admin-password" className="block font-semibold text-[#f0f0f0]">Admin password</label>
          <input id="admin-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} className={field} />
          <button type="submit" disabled={busy} className={quietButton}>Sign in with the password</button>
        </form>
      )}
    </Card>
  );
}

/** /admin/setup#token, where a one-time setup link leads. */
export function SetUpPasskey() {
  // Read once, then taken out of the address bar and history.
  const [token] = useState(() => window.location.hash.slice(1));
  const [error, setError] = useState(token ? "" : "This setup link is incomplete. Open the full link you were sent.");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => window.history.replaceState(null, "", "/admin/setup"), []);

  async function submit() {
    setBusy(true);
    setError("");
    try {
      await addPasskey(token);
      setDone(true);
    } catch (err) {
      setError(passkeyMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <Card title="You're set up" subtitle="Next, add a second device so losing one never locks you out." footnote="You'll find Add another device under Security.">
        <button type="button" onClick={() => window.location.replace("/admin?view=security")} className={mainButton}>Continue</button>
      </Card>
    );
  }
  return (
    <Card title="Set up your passkey" subtitle="Tommy Top Decker team only" error={error} footnote="Your device will ask for your face, fingerprint or PIN. This link works once.">
      <button type="button" disabled={busy || !token} onClick={() => void submit()} className={mainButton}>{busy ? "Setting up..." : "Create my passkey"}</button>
    </Card>
  );
}
