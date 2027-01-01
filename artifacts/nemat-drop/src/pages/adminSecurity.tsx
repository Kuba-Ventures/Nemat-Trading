import { useCallback, useEffect, useState } from "react";
import { addPasskey, AdminCallError, callAdmin, passkeyMessage, SIGNED_OUT_EVENT, withConfirmation } from "./adminApi";

type Passkey = { id: string; label: string; createdAt: string; lastUsedAt: string | null; current: boolean };
type Person = { email: string; isOwner: boolean; allowed: boolean; linkExpiresAt: string | null; passkeys: Passkey[] };
type LogEntry = { at: string; event: string; email: string | null; ip: string; device: string; newDevice: boolean };
type Overview = { isOwner: boolean; alertsOn: boolean; people: Person[]; log: LogEntry[]; failures: LogEntry[] };

const when = (value: string) =>
  new Date(value).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const quiet = "rounded border border-white/10 px-4 py-2 text-xs text-gray-300 transition-colors hover:border-white/30 hover:text-white disabled:opacity-50";
const pill = "rounded border border-cyan-400/20 px-2 py-0.5 text-[10px] uppercase tracking-[0.15em] text-cyan-400";

// Who can get in and with what. The owner sees everyone and the sign-in log;
// everyone else sees only their own passkeys.
export function Security({ withPasskey }: { withPasskey: boolean }) {
  return (
    <div>
      <div className="mb-8">
        <div className="mb-1 text-[10px] uppercase tracking-[0.3em] text-gray-500">Nemat Trading</div>
        <h1 className="text-2xl font-bold text-white">Security</h1>
        <p className="mt-1 text-sm text-gray-500">Sign-ins last 12 hours, or 30 minutes if left idle.</p>
      </div>
      {withPasskey ? <Access /> : (
        <p className="rounded border border-white/[0.06] px-5 py-8 text-sm text-gray-400">
          You signed in with the password. To see this page, sign out and sign in with your passkey. If you don't have one yet, sign out and choose &ldquo;First time here?&rdquo;, or ask the site owner for a setup link.
        </p>
      )}
    </div>
  );
}

function Access() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ email: string; url: string; copied: boolean } | null>(null);
  // The button waiting for a second press, because what it does can't be undone.
  const [confirming, setConfirming] = useState("");

  const fail = useCallback((err: unknown) => {
    if (err instanceof AdminCallError && err.status === 401) window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
    setError(passkeyMessage(err));
  }, []);
  const load = useCallback(async () => setOverview(await callAdmin<Overview>("security")), []);
  useEffect(() => void load().catch(fail), [load, fail]);

  async function run(change: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    setConfirming("");
    try {
      await withConfirmation(change);
      await load();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  }
  const sendLink = (action: "link" | "reset", email: string) =>
    run(async () => {
      const made = await callAdmin<{ link: string }>("security", { action, email });
      setLink({ email, url: made.link, copied: false });
    });
  const confirmFirst = (key: string, change: () => void) => (confirming === key ? change() : setConfirming(key));
  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setLink({ ...link, copied: true });
    } catch {
      setError("The link could not be copied. Select it and copy it yourself.");
    }
  };

  return (
    <>
      {error && <p role="alert" className="mb-4 rounded border border-red-400/20 px-4 py-3 text-sm text-red-400">{error}</p>}
      {link && (
        <section className="mb-4 rounded border border-cyan-400/20 p-5">
          <h2 className="break-words text-sm font-bold text-white">Setup link for {link.email}</h2>
          <p className="mt-1 text-sm text-gray-500">Send it to them privately. It works once, for 24 hours, and won't be shown again.</p>
          <input readOnly aria-label="Setup link" value={link.url} onFocus={(e) => e.target.select()}
            className="my-3 block w-full rounded border border-white/10 bg-black px-3 py-2 font-mono text-xs text-gray-300" />
          <button type="button" onClick={copy} className={quiet}>{link.copied ? "Copied" : "Copy link"}</button>
        </section>
      )}
      {!overview && !error && <p role="status" className="py-12 text-center text-sm text-gray-600">Loading...</p>}
      {overview && (
        <>
          <button type="button" disabled={busy} onClick={() => void run(() => addPasskey())} className={`mb-4 ${quiet}`}>Add another device</button>
          <ul className="space-y-3" aria-label="People">
            {overview.people.map((person) => (
              <PersonRow key={person.email} person={person}>
                {overview.isOwner && !person.isOwner && person.allowed && (person.passkeys.length === 0 ? (
                  <button type="button" disabled={busy} onClick={() => void sendLink("link", person.email)} className={quiet}>Create setup link</button>
                ) : (
                  <button type="button" disabled={busy} onClick={() => confirmFirst(person.email, () => void sendLink("reset", person.email))} className={quiet}>
                    {confirming === person.email ? "Yes, remove all their passkeys" : "Reset access"}
                  </button>
                ))}
                <ul className="w-full">
                  {person.passkeys.map((passkey) => (
                    <li key={passkey.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] py-3">
                      <div>
                        <div className="text-sm text-gray-300">{passkey.label}</div>
                        <div className="text-xs text-gray-500">
                          {passkey.current ? "In use now" : passkey.lastUsedAt ? `Last used ${when(passkey.lastUsedAt)}` : `Added ${when(passkey.createdAt)}`}
                        </div>
                      </div>
                      {!passkey.current && (
                        <button type="button" disabled={busy} className={quiet}
                          onClick={() => confirmFirst(passkey.id, () => void run(() => callAdmin("security", { action: "remove", passkey: passkey.id })))}>
                          {confirming === passkey.id ? "Yes, remove" : "Remove"}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </PersonRow>
            ))}
          </ul>
          {overview.isOwner && (
            <>
              {!overview.alertsOn && (
                <p className="mt-8 text-sm text-gray-500">Alert emails are not connected yet. New devices are still marked below.</p>
              )}
              <Log title="Sign-in log" entries={overview.log} />
              <Log title="Failed tries" entries={overview.failures} />
            </>
          )}
        </>
      )}
    </>
  );
}

function PersonRow({ person, children }: { person: Person; children: React.ReactNode }) {
  const note = !person.allowed ? "No longer allowed. Remove their passkeys so they can't be used if this person is added back."
    : person.passkeys.length === 1 ? "Needs a backup device"
    : person.passkeys.length > 1 ? null
    : person.linkExpiresAt ? `Setup link sent, ends ${when(person.linkExpiresAt)}` : "Not set up yet";
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 rounded border border-white/[0.06] px-5 pb-2 pt-4">
      <div className="min-w-0 pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="break-all text-sm text-white">{person.email}</strong>
          {person.isOwner && <span className={pill}>Owner</span>}
        </div>
        {note && <div className="mt-1 text-xs text-amber-300">{note}</div>}
      </div>
      {children}
    </li>
  );
}

function Log({ title, entries }: { title: string; entries: LogEntry[] }) {
  return (
    <section className="mt-8">
      <h2 className="mb-3 text-sm font-bold text-white">{title}</h2>
      {entries.length === 0 && <p className="text-sm text-gray-600">Nothing yet.</p>}
      <ul className="divide-y divide-white/[0.06] rounded border border-white/[0.06] empty:hidden">
        {entries.map((entry, index) => (
          <li key={index} className="grid gap-x-4 gap-y-1 px-5 py-3 text-xs text-gray-500 sm:grid-cols-[1fr_1fr_auto]">
            <div className="min-w-0">
              <span className="text-sm text-gray-200">{entry.event[0].toUpperCase() + entry.event.slice(1)}</span>
              {entry.newDevice && <span className="ml-2 text-amber-300">New device</span>}
              <div className="break-all">{entry.email ?? "Unknown person"}</div>
            </div>
            <div className="min-w-0 break-all">{entry.device}<br />{entry.ip}</div>
            <div className="whitespace-nowrap">{when(entry.at)}</div>
          </li>
        ))}
      </ul>
    </section>
  );
}
