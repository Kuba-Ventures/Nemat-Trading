import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import express from "express";
import adminAccessRouter from "../routes/adminAccess";
import { requireAdmin, requireAdminInBackground, requireConfirmedAdmin } from "./adminAuth";
import { hash } from "./adminConfig";
import { adminDatabase } from "./testing/adminDatabase";
import { fakePasskey } from "./testing/fakePasskey";

// The whole sign-in, over HTTP, against a real database with made-up people.

const ORIGIN = "https://shop.example";
const OWNER = "owner@example.com";
const PARTNER = "partner@example.com";
const PROXY_SECRET = "test-proxy-secret-that-is-long-enough";

let db: Awaited<ReturnType<typeof adminDatabase>>;
let server: Server;
let base: string;
let emails: string[];
let resendUp = true;
let sent: { to: string; text: string }[];
let nextIp = 0;
const freshIp = () => `10.0.${nextIp >> 8}.${nextIp++ & 255}`;
const realFetch = globalThis.fetch;
const realError = console.error;

before(async () => {
  db = await adminDatabase();
  const app = express();
  app.use(express.json());
  app.use("/api", adminAccessRouter);
  // Loaded late, because it needs the database address set above.
  app.use("/api/real", (await import("../routes/orders")).default);
  app.get("/api/admin/orders", requireAdmin, (_req, res) => void res.json({ orders: [] }));
  app.post("/api/admin/products", requireConfirmedAdmin, (_req, res) => void res.json({ ok: true }));
  app.get("/api/admin/dependency-health", requireAdminInBackground, (_req, res) => void res.json({ ok: true }));
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    if (String(input) !== "https://api.resend.com/emails") return realFetch(input, init);
    if (!resendUp) throw new Error("down");
    const { to, text } = JSON.parse(init!.body as string);
    sent.push({ to, text });
    emails.push(text);
    return Response.json({});
  }) as typeof fetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  server.close();
  await db.close();
});
beforeEach(async () => {
  await db.clear();
  emails = [];
  sent = [];
  resendUp = true;
  console.error = realError;
  for (const name of ["ADMIN_PASSWORD", "ADMIN_PASSWORD_SIGN_IN", "ADMIN_ACCEPT_LEGACY_KEY", "ADMIN_SECRET"]) delete process.env[name];
  Object.assign(process.env, {
    ADMIN_ORIGIN: ORIGIN,
    ADMIN_RP_ID: "shop.example",
    ADMIN_ALLOWED_EMAIL_ADDRESSES: `${OWNER}, Partner@Example.com`,
    ADMIN_OWNER_EMAIL: OWNER,
    ADMIN_PROXY_SECRET: PROXY_SECRET,
    RESEND_API_KEY: "test-key",
    ADMIN_ALERT_FROM: "alerts@example.com",
  });
});

type Passkey = ReturnType<typeof fakePasskey>;
type Lies = NonNullable<Parameters<Passkey["get"]>[1]>;

// A browser behind our proxy: keeps cookies between calls.
function browser(ip = freshIp()) {
  const jar = new Map<string, string>();
  const call = async (path: string, body?: object, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-admin-proxy": PROXY_SECRET,
        "x-admin-client-ip": ip,
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    for (const cookie of response.headers.getSetCookie()) {
      assert.match(cookie, /^__Host-ttd_\w+=[^;]*; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=\d+$/);
      const [, name, value] = cookie.match(/^([^=]+)=([^;]*)/)!;
      jar.set(name, value);
    }
    return { status: response.status, body: (await response.json()) as any };
  };
  return {
    jar,
    call,
    async setUp(token: string | undefined, passkey: Passkey, lies?: Lies) {
      const start = await call("setup", { token });
      if (start.status !== 200) return start;
      return call("setup", { token, id: start.body.id, response: passkey.create(start.body.options, lies) });
    },
    async signIn(passkey: Passkey, lies?: Lies) {
      const start = await call("login", {});
      if (start.status !== 200) return start;
      return call("login", { id: start.body.id, response: passkey.get(start.body.options, lies) });
    },
  };
}

async function addLink(email: string, token = `link-for-${email}`) {
  await db.query("insert into admin_setup_links (token_hash, email, created_by) values ($1, $2, 'test')", [hash(token), email]);
  return token;
}
async function signedIn(email: string) {
  const person = { ...browser(), passkey: fakePasskey(ORIGIN) };
  assert.equal((await person.setUp(await addLink(email), person.passkey)).status, 200);
  return person;
}
type Person = Awaited<ReturnType<typeof signedIn>>;
const status = async (answer: Promise<{ status: number }>) => (await answer).status;
const events = async () => (await db.table("log")).map((entry) => entry.event);
const COOKIE = "__Host-ttd_admin";
const LIES: Lies[] = [{ origin: "https://evil.example" }, { origin: "https://www.shop.example" }, { rpID: "evil.example" }, { userVerified: false }, { challenge: "b2xk" }];

/** Acts at the last moment: after every check in the API, just before one database function runs. */
const justBefore = (name: string, act: () => Promise<unknown>) =>
  db.beforeQuery(async (sql) => {
    if (!sql.includes(name)) return;
    db.beforeQuery(null);
    await act();
  });

describe("setting up a passkey", () => {
  test("signs the person in, works once and stores only hashes", async () => {
    const owner = await signedIn(OWNER);
    assert.deepEqual((await owner.call("session")).body, { email: OWNER, isOwner: true, withPasskey: true });
    assert.equal(await status(owner.call("orders")), 200);
    assert.equal(await status(browser().setUp(`link-for-${OWNER}`, fakePasskey(ORIGIN))), 401);
    assert.ok(!JSON.stringify(await db.table("sessions")).includes(owner.jar.get(COOKIE)!));
  });

  test("asks for a discoverable passkey with face, fingerprint or PIN, on the shop's domain", async () => {
    const { body } = await browser().call("setup", { token: await addLink(OWNER) });
    assert.equal(body.options.rp.id, "shop.example");
    assert.equal(body.options.authenticatorSelection.residentKey, "required");
    assert.equal(body.options.authenticatorSelection.userVerification, "required");
  });

  test("gives each passkey a random user id that says nothing about the person", async () => {
    const token = await addLink(OWNER);
    const ids = new Set<string>();
    for (let i = 0; i < 3; i++) ids.add((await browser().call("setup", { token })).body.options.user.id);
    assert.equal(ids.size, 3);
    for (const id of ids) assert.ok(Buffer.from(id, "base64url").length >= 32);
  });

  test("signs in by passkey id, whatever user id the device sends", async () => {
    const owner = await signedIn(OWNER);
    const partner = await signedIn(PARTNER);
    for (const userHandle of [undefined, Buffer.from(hash(`old:${OWNER}`), "hex").toString("base64url"), Buffer.from(PARTNER).toString("base64url")]) {
      const visitor = browser();
      const start = await visitor.call("login", {});
      const response = owner.passkey.get(start.body.options);
      Object.assign(response.response, { userHandle });
      assert.equal(await status(visitor.call("login", { id: start.body.id, response })), 200);
      assert.equal((await visitor.call("session")).body.email, OWNER);
    }
    assert.equal((await partner.call("session")).body.email, PARTNER);
  });

  test("refuses made-up, missing, expired and no-longer-allowed links", async () => {
    assert.equal(await status(browser().setUp("made-up", fakePasskey(ORIGIN))), 401);
    assert.equal(await status(browser().setUp(undefined, fakePasskey(ORIGIN))), 401);
    assert.equal(await status(browser().setUp(await addLink("stranger@example.com"), fakePasskey(ORIGIN))), 401);
    const token = await addLink(OWNER);
    await db.passMinutes(24 * 60 + 1);
    assert.equal(await status(browser().setUp(token, fakePasskey(ORIGIN))), 401);
    assert.equal((await db.table("passkeys")).length, 0);
  });

  test("refuses a passkey made for another site or without checking the person", async () => {
    const token = await addLink(OWNER);
    for (const lies of LIES) assert.equal(await status(browser().setUp(token, fakePasskey(ORIGIN), lies)), 400);
    assert.equal((await db.table("passkeys")).length, 0);
  });

  test("lets only one of several people racing for a link use it", async () => {
    const token = await addLink(OWNER);
    const results = await Promise.all(Array.from({ length: 8 }, () => status(browser().setUp(token, fakePasskey(ORIGIN)))));
    assert.equal(results.filter((result) => result === 200).length, 1);
    assert.equal((await db.table("passkeys")).length, 1);
  });

  test("keeps the link usable when saving fails", async () => {
    const token = await addLink(OWNER);
    console.error = () => {};
    await db.exec("alter table admin_passkeys add constraint broken check (false)");
    assert.equal(await status(browser().setUp(token, fakePasskey(ORIGIN))), 500);
    await db.exec("alter table admin_passkeys drop constraint broken");
    assert.equal(await status(browser().setUp(token, fakePasskey(ORIGIN))), 200);
  });
});

describe("emailed setup links", () => {
  const ask = (email: unknown, person = browser()) => person.call("setup/email", { email } as object);
  // The work happens after the answer, so give it time to finish.
  const settled = () => new Promise((resolve) => setTimeout(resolve, 60));
  const links = () => sent.filter(({ text }) => text.includes("/admin/setup#"));
  const tokenIn = (text: string) => text.match(/^https:\/\/shop\.example\/admin\/setup#([\w-]{43})$/m)![1];

  test("email the person a link that sets up their first passkey once", async () => {
    assert.deepEqual(await ask("  PARTNER@example.com "), { status: 200, body: { ok: true } });
    await settled();
    assert.deepEqual(links().map(({ to }) => to), [PARTNER]);
    const token = tokenIn(links()[0].text);
    assert.equal((await db.table("setup_links"))[0].token_hash, hash(token));
    const person = browser();
    assert.equal(await status(person.setUp(token, fakePasskey(ORIGIN))), 200);
    assert.deepEqual((await person.call("session")).body, { email: PARTNER, isOwner: false, withPasskey: true });
    assert.equal(await status(browser().setUp(token, fakePasskey(ORIGIN))), 401);
    assert.ok(sent.some(({ to, text }) => to === OWNER && text.includes(`A passkey was added for ${PARTNER}.`)));
  });

  test("answer everyone the same way, before looking anyone up", async () => {
    await signedIn(OWNER);
    sent = [];
    let queries = 0;
    const answers = [];
    for (const email of [PARTNER, OWNER, "stranger@example.com", "", null, undefined, { a: 1 }, [PARTNER, "stranger@example.com"]]) {
      db.beforeQuery(() => { queries += 1; throw new Error("down"); });
      console.error = () => {};
      answers.push(await ask(email));
    }
    await settled();
    assert.ok(answers.every((answer) => answer.status === 200 && JSON.stringify(answer.body) === '{"ok":true}'));
    // Only the allowed people reach the database at all.
    assert.equal(queries, 2);
    assert.equal(sent.length, 0);
  });

  test("never go to strangers, the owner or anyone who has a passkey", async () => {
    await ask(OWNER);
    await signedIn(PARTNER);
    for (const email of [PARTNER, "stranger@example.com", `${PARTNER},stranger@example.com`]) await ask(email);
    await settled();
    assert.equal(links().length, 0);
    assert.equal((await db.table("setup_links")).length, 0);
  });

  test("stop working after 15 minutes, and when the person leaves the list", async () => {
    await ask(PARTNER);
    await settled();
    await db.passMinutes(16);
    assert.equal(await status(browser().setUp(tokenIn(links()[0].text), fakePasskey(ORIGIN))), 401);
    await ask(PARTNER);
    await settled();
    process.env.ADMIN_ALLOWED_EMAIL_ADDRESSES = OWNER;
    assert.equal(await status(browser().setUp(tokenIn(links()[1].text), fakePasskey(ORIGIN))), 401);
  });

  test("can't be used by a stranger to cancel a working link, emailed or from the owner", async () => {
    await ask(PARTNER);
    await settled();
    await Promise.all(Array.from({ length: 8 }, () => ask(PARTNER)));
    await settled();
    assert.equal(links().length, 1);
    assert.equal(await status(browser().setUp(tokenIn(links()[0].text), fakePasskey(ORIGIN))), 200);

    await db.clear();
    const token = await addLink(PARTNER);
    await ask(PARTNER);
    await settled();
    assert.equal(await status(browser().setUp(token, fakePasskey(ORIGIN))), 200);
  });

  test("send one email however many people ask at the same moment", async () => {
    await Promise.all(Array.from({ length: 10 }, () => ask(PARTNER)));
    await settled();
    assert.equal(links().length, 1);
  });

  test("go out at most five times a day per person", async () => {
    for (let i = 0; i < 7; i++) {
      await ask(PARTNER);
      await settled();
      await db.passMinutes(16);
    }
    assert.equal(links().length, 5);
    await db.passMinutes(24 * 60);
    await ask(PARTNER);
    await settled();
    assert.equal(links().length, 6);
  });

  test("can be asked for five times from one address, whoever's email it is", async () => {
    const person = browser();
    for (let i = 0; i < 5; i++) assert.equal(await status(ask("stranger@example.com", person)), 200);
    assert.equal(await status(ask(PARTNER, person)), 429);
    await settled();
    assert.equal(links().length, 0);
  });

  test("can be asked for again straight away when the email fails", async () => {
    console.error = () => {};
    resendUp = false;
    await ask(PARTNER);
    await settled();
    assert.equal((await db.table("setup_links")).length, 0);
    assert.deepEqual(await events(), ["setup link email failed"]);
    resendUp = true;
    await ask(PARTNER);
    await settled();
    assert.equal(links().length, 1);
  });

  test("are offered only when email is set up, and only to our own page", async () => {
    assert.equal((await browser().call("session")).body.emailedSetup, true);
    assert.equal(await status(browser().call("setup/email", { email: PARTNER }, { origin: "https://evil.example" })), 403);
    assert.equal(await status(browser().call("setup/email", { email: PARTNER }, { "x-admin-proxy": "wrong" })), 503);
    delete process.env.ADMIN_ALERT_FROM;
    assert.equal((await browser().call("session")).body.emailedSetup, false);
    assert.equal(await status(ask(PARTNER)), 200);
    await settled();
    assert.equal(sent.length, 0);
    assert.equal((await db.table("setup_links")).length, 0);
  });

  test("end when the owner makes a link or resets the person", async () => {
    const owner = await signedIn(OWNER);
    await ask(PARTNER);
    await settled();
    const emailed = tokenIn(links()[0].text);
    const made = await owner.call("security", { action: "link", email: PARTNER });
    assert.equal(await status(browser().setUp(emailed, fakePasskey(ORIGIN))), 401);
    assert.equal(await status(browser().setUp(made.body.link.split("#")[1], fakePasskey(ORIGIN))), 200);
  });
});

describe("signing in", () => {
  test("works with the person's passkey and alerts only on a new device", async () => {
    const owner = await signedIn(OWNER);
    emails = [];
    assert.equal(await status(owner.signIn(owner.passkey)), 200);
    assert.equal(emails.length, 0);
    assert.equal(await status(browser().signIn(owner.passkey)), 200);
    assert.equal(emails.length, 1);
    assert.match(emails[0], /new device/);
    assert.equal((await db.table("log")).filter((entry) => entry.new_device).length, 2);
  });

  test("refuses fake sites, missing face or PIN, stale challenges and unknown passkeys", async () => {
    const owner = await signedIn(OWNER);
    for (const lies of LIES) {
      const visitor = browser();
      assert.equal(await status(visitor.signIn(owner.passkey, lies)), 401);
      assert.equal(await status(visitor.call("orders")), 401);
    }
    assert.equal(await status(browser().signIn(fakePasskey(ORIGIN))), 401);
  });

  test("refuses a captured answer sent again, even at the same moment", async () => {
    const owner = await signedIn(OWNER);
    const start = await owner.call("login", {});
    const answer = { id: start.body.id, response: owner.passkey.get(start.body.options) };
    const results = await Promise.all(Array.from({ length: 6 }, () => status(browser().call("login", answer))));
    assert.deepEqual(results.sort(), [200, 400, 400, 400, 400, 400]);
  });

  test("never moves a passkey's use counter back, even when two sign-ins overlap", async () => {
    const owner = await signedIn(OWNER);
    const late = browser();
    const start = await late.call("login", {});
    const older = owner.passkey.get(start.body.options);
    // The newer answer lands after the older one was checked, before it is saved.
    justBefore("admin_start_session", async () => assert.equal(await status(browser().signIn(owner.passkey)), 200));
    assert.equal(await status(late.call("login", { id: start.body.id, response: older })), 401);
    assert.equal(Number((await db.table("passkeys"))[0].counter), 3);

    await db.exec("update admin_passkeys set counter = 0");
    for (const [token, counter, works] of [["a", 0, true], ["b", 0, true], ["c", 5, true], ["d", 5, false], ["e", 0, false]] as const) {
      const { rows } = await db.query(
        "select admin_start_session($1, null, $2, $3, $4, 'ip', 'device', 'hash') as answer",
        [token, OWNER, owner.passkey.id, counter],
      );
      assert.equal(rows[0].answer !== null, works, `counter ${counter}`);
    }
  });

  test("survives malformed answers", async () => {
    await signedIn(OWNER);
    for (const response of [null, 1, "x", [], {}, { id: {} }]) {
      const visitor = browser();
      const start = await visitor.call("login", {});
      assert.equal(await status(visitor.call("login", { id: start.body.id, response })), 401);
    }
  });

  test("blocks an address for 15 minutes after five failures, alerting once", async () => {
    const owner = await signedIn(OWNER);
    emails = [];
    const attacker = browser();
    for (let i = 0; i < 5; i++) assert.equal(await status(attacker.signIn(fakePasskey(ORIGIN))), 401);
    assert.equal(await status(attacker.signIn(owner.passkey)), 429);
    assert.equal(await status(attacker.setUp(await addLink(PARTNER), fakePasskey(ORIGIN))), 429);
    assert.equal(emails.filter((email) => email.includes("Blocked")).length, 1);
    assert.equal(await status(owner.signIn(owner.passkey)), 200);
    await db.passMinutes(16);
    assert.equal(await status(attacker.signIn(owner.passkey)), 200);
  });

  test("logs five failures and sends one alert however many arrive at once", async () => {
    const attacker = browser();
    await Promise.all(Array.from({ length: 40 }, () => attacker.call("setup", { token: "made-up" })));
    assert.equal(emails.length, 1);
    assert.equal((await events()).filter((event) => event === "sign-in failed").length, 5);
  });

  test("an attack from many addresses emails once an hour and can't push real events out of view", async () => {
    const owner = await signedIn(OWNER);
    const real = (await owner.call("security")).body.log.length;
    emails = [];
    const attack = () => Promise.all(Array.from({ length: 12 }, async () => {
      const attacker = browser();
      for (let i = 0; i < 5; i++) await attacker.call("setup", { token: "made-up" });
    }));
    await attack();
    assert.equal(emails.length, 1);
    const seen = (await owner.call("security")).body;
    assert.equal(seen.log.length, real);
    assert.equal(seen.failures.length, 20);
    await db.passMinutes(61);
    await attack();
    assert.equal(emails.length, 2);
  });
});

describe("where calls come from", () => {
  test("changes are refused from any other site, or without JSON", async () => {
    const owner = await signedIn(OWNER);
    for (const origin of ["https://evil.example", "https://www.shop.example", "null", ""]) {
      for (const path of ["login", "login/password", "setup", "security", "logout", "products"]) {
        assert.equal(await status(owner.call(path, {}, { origin })), 403, `${path} from ${origin}`);
      }
    }
    for (const path of ["login", "setup", "security", "logout"]) {
      assert.equal(await status(owner.call(path, {}, { "content-type": "text/plain" })), 415, path);
    }
    assert.equal(await status(owner.call("session")), 200);
    assert.equal(await status(owner.call("products", {})), 200);
  });

  test("a valid session is refused without our proxy's proof", async () => {
    const owner = await signedIn(OWNER);
    const cookie = [...owner.jar].map(([name, value]) => `${name}=${value}`).join("; ");
    for (const path of ["session", "orders", "security"]) {
      assert.equal((await fetch(`${base}/${path}`, { headers: { cookie, origin: ORIGIN } })).status, 401);
      assert.equal(await status(owner.call(path, undefined, { "x-admin-proxy": "wrong" })), 503);
    }
  });
});

describe("sessions", () => {
  test("end after 12 hours even in constant use", async () => {
    const owner = await signedIn(OWNER);
    for (let i = 0; i < 12 * 3 - 1; i++) {
      await db.passMinutes(20);
      assert.equal(await status(owner.call("session")), 200);
    }
    await db.passMinutes(21);
    assert.equal(await status(owner.call("session")), 401);
  });

  test("end after 30 idle minutes, even while an open page polls in the background", async () => {
    const owner = await signedIn(OWNER);
    await db.passMinutes(20);
    assert.equal(await status(owner.call("dependency-health")), 200);
    await db.passMinutes(11);
    assert.equal(await status(owner.call("dependency-health")), 401);
    assert.equal(await status(owner.call("orders")), 401);
  });

  test("end on sign-out, and when the email leaves the allowed list", async () => {
    const owner = await signedIn(OWNER);
    const stolen = owner.jar.get(COOKIE)!;
    assert.equal(await status(owner.call("logout", {})), 200);
    owner.jar.set(COOKIE, stolen);
    assert.equal(await status(owner.call("orders")), 401);

    assert.equal(await status(owner.signIn(owner.passkey)), 200);
    process.env.ADMIN_ALLOWED_EMAIL_ADDRESSES = PARTNER;
    process.env.ADMIN_OWNER_EMAIL = PARTNER;
    assert.equal(await status(owner.call("orders")), 401);
    assert.equal(await status(browser().signIn(owner.passkey)), 401);
  });

  test("a new sign-in ends the one this browser had", async () => {
    const owner = await signedIn(OWNER);
    const first = owner.jar.get(COOKIE)!;
    assert.equal(await status(owner.signIn(owner.passkey)), 200);
    owner.jar.set(COOKIE, first);
    assert.equal(await status(owner.call("session")), 401);
  });

  test("bulk, permanent and publishing changes need a passkey used in the last 10 minutes", async () => {
    const owner = await signedIn(OWNER);
    assert.equal(await status(owner.call("products", {})), 200);
    await db.passMinutes(11);
    assert.equal(await status(owner.call("orders")), 200);
    const refused = await owner.call("products", {});
    assert.equal(refused.status, 403);
    assert.equal(refused.body.confirm, true);
    assert.equal(await status(owner.signIn(owner.passkey)), 200);
    assert.equal(await status(owner.call("products", {})), 200);
  });
});

describe("customer orders", () => {
  // The shop's own routes. Past the sign-in check they answer 500 here, having no shop tables.
  const calls: [string, object?][] = [
    ["orders"], ["orders/x/tracking", { tracking: "9400111899223344556677" }], ["orders/x/shipped-untracked", {}],
    ["orders/x/email-tracking", {}], ["orders/refresh-tracking", {}],
  ];
  const ask = async (person: { call: Person["call"] }) => {
    const answers: number[] = [];
    for (const [path, body] of calls) answers.push((await person.call(`../real/admin/${path}`, body)).status);
    return answers;
  };

  test("need a passkey used in the last 10 minutes, asked for before an action runs", async () => {
    console.error = () => {};
    const owner = await signedIn(OWNER);
    assert.ok((await ask(owner)).every((code) => code !== 401 && code !== 403));
    await db.passMinutes(11);
    assert.deepEqual(await ask(owner), [403, 403, 403, 403, 403]);
    assert.equal((await owner.call("../real/admin/orders")).body.confirm, true);
  });

  test("stay open to a password session while the switch is on", async () => {
    console.error = () => {};
    Object.assign(process.env, { ADMIN_PASSWORD: "correct horse battery", ADMIN_PASSWORD_SIGN_IN: "1" });
    const partner = browser();
    assert.equal(await status(partner.call("login/password", { email: PARTNER, password: "correct horse battery" })), 200);
    await db.passMinutes(11);
    assert.ok((await ask(partner)).every((code) => code !== 401 && code !== 403));
  });
});

describe("someone taken off the allowed list", () => {
  const disallow = () => { process.env.ADMIN_ALLOWED_EMAIL_ADDRESSES = OWNER; };
  const allowAgain = () => { process.env.ADMIN_ALLOWED_EMAIL_ADDRESSES = `${OWNER},${PARTNER}`; };

  test("loses their session for good at their next call, even if added back", async () => {
    const partner = await signedIn(PARTNER);
    disallow();
    assert.equal(await status(partner.call("orders")), 401);
    assert.equal((await db.table("sessions")).length, 0);
    allowAgain();
    assert.equal(await status(partner.call("orders")), 401);
  });

  test("loses it when the owner opens Security, without making a call", async () => {
    const owner = await signedIn(OWNER);
    const partner = await signedIn(PARTNER);
    disallow();
    assert.equal(await status(owner.call("security")), 200);
    allowAgain();
    assert.equal(await status(partner.call("orders")), 401);
  });

  test("shows on Security, for the owner only, until their last passkey is removed", async () => {
    const owner = await signedIn(OWNER);
    const partner = await signedIn(PARTNER);
    const people = async (person: Person) => (await person.call("security")).body.people.map((each: any) => [each.email, each.allowed, each.passkeys.length]);
    assert.deepEqual(await people(partner), [[PARTNER, true, 1]]);
    assert.deepEqual(await people(owner), [[OWNER, true, 1], [PARTNER, true, 1]]);
    disallow();
    assert.deepEqual(await people(owner), [[OWNER, true, 1], [PARTNER, false, 1]]);
    assert.equal(await status(owner.call("security", { action: "link", email: PARTNER })), 400);
    assert.equal(await status(owner.call("security", { action: "reset", email: PARTNER })), 400);
    assert.equal(await status(owner.call("security", { action: "remove", passkey: partner.passkey.id })), 200);
    assert.deepEqual(await people(owner), [[OWNER, true, 1]]);
    allowAgain();
    assert.equal(await status(partner.signIn(partner.passkey)), 401);
  });

  test("can't use a setup link they were refused with, even if added back", async () => {
    const token = await addLink(PARTNER);
    disallow();
    assert.equal(await status(browser().setUp(token, fakePasskey(ORIGIN))), 401);
    allowAgain();
    assert.equal(await status(browser().setUp(token, fakePasskey(ORIGIN))), 401);
  });
});

describe("the Security page", () => {
  test("lets the owner send links and reset people, and nobody else", async () => {
    const owner = await signedIn(OWNER);
    const made = await owner.call("security", { action: "link", email: PARTNER });
    const token = made.body.link.split("#")[1];
    assert.equal(made.body.link, `${ORIGIN}/admin/setup#${token}`);
    assert.ok(!JSON.stringify(await db.table("setup_links")).includes(token));

    const partner = { ...browser(), passkey: fakePasskey(ORIGIN) };
    assert.equal(await status(partner.setUp(token, partner.passkey)), 200);
    assert.equal(await status(partner.call("security", { action: "link", email: PARTNER })), 403);
    assert.equal(await status(partner.call("security", { action: "reset", email: OWNER })), 403);
    assert.equal(await status(partner.call("security", { action: "remove", passkey: owner.passkey.id })), 404);
    const seen = (await partner.call("security")).body;
    assert.deepEqual(seen.people.map((person: { email: string }) => person.email), [PARTNER]);
    assert.deepEqual([...seen.log, ...seen.failures], []);

    assert.equal(await status(owner.call("security", { action: "reset", email: PARTNER })), 200);
    assert.equal(await status(partner.call("orders")), 401);
    assert.equal(await status(partner.signIn(partner.passkey)), 401);
    assert.equal(await status(owner.call("security", { action: "link", email: "stranger@example.com" })), 400);
    assert.equal(await status(owner.call("security", { action: "reset", email: OWNER })), 400);
  });

  test("leaves one working link however many are made at once", async () => {
    const owner = await signedIn(OWNER);
    const made = await Promise.all(Array.from({ length: 6 }, () => owner.call("security", { action: "link", email: PARTNER })));
    assert.ok(made.every((answer) => answer.status === 200));
    const links = await db.table("setup_links");
    assert.equal(links.length, 1);
    assert.equal((await events()).filter((event) => event === "setup link created").length, 6);
    const working = made.filter((answer) => hash(answer.body.link.split("#")[1]) === links[0].token_hash);
    assert.equal(working.length, 1);
  });

  const reset = (owner: Person) => async () =>
    assert.equal(await status(owner.call("security", { action: "reset", email: PARTNER })), 200);

  test("never saves a passkey that was being added while the person was reset", async () => {
    const owner = await signedIn(OWNER);
    const partner = await signedIn(PARTNER);
    const rogue = fakePasskey(ORIGIN);
    justBefore("admin_add_passkey", reset(owner));
    assert.equal(await status(partner.setUp(undefined, rogue)), 401);
    assert.equal(await status(partner.signIn(rogue)), 401);
  });

  test("never starts a session for someone reset while signing in", async () => {
    const owner = await signedIn(OWNER);
    const partner = await signedIn(PARTNER);
    justBefore("admin_start_session", reset(owner));
    assert.equal(await status(partner.signIn(partner.passkey)), 401);
    assert.ok((await db.table("sessions")).every((session) => session.email === OWNER));
  });

  // Each limit runs out between the API's check and the database's.
  for (const [limit, change] of [
    ["10 minutes", "created_at = created_at - interval '11 minutes'"],
    ["30 idle minutes", "last_seen_at = last_seen_at - interval '31 minutes'"],
    ["12 hours", "expires_at = expires_at - interval '12 hours'"],
  ]) {
    test(`changes nothing when the sign-in passes ${limit} at the last moment`, async () => {
      const expire = () => db.exec(`update admin_sessions set ${change}`);
      const owner = await signedIn(OWNER);
      const partner = await signedIn(PARTNER);
      justBefore("admin_add_passkey", expire);
      assert.equal(await status(owner.setUp(undefined, fakePasskey(ORIGIN))), 401);
      await owner.signIn(owner.passkey);
      justBefore("admin_remove_passkey", expire);
      assert.equal(await status(owner.call("security", { action: "remove", passkey: partner.passkey.id })), 409);
      await owner.signIn(owner.passkey);
      justBefore("admin_create_setup_link", expire);
      assert.equal(await status(owner.call("security", { action: "reset", email: PARTNER })), 401);
      assert.equal((await db.table("passkeys")).length, 2);
      assert.equal((await db.table("setup_links")).length, 0);
    });
  }

  test("the database itself refuses people who aren't allowed or aren't the owner", async () => {
    const owner = await signedIn(OWNER);
    const partner = await signedIn(PARTNER);
    const [ownerSession, partnerSession] = [owner, partner].map((person) => hash(person.jar.get(COOKIE)!));
    const ask = async (sql: string, values: unknown[]) => (await db.query(`select ${sql} as answer`, values)).rows[0].answer;
    const both = [OWNER, PARTNER];
    const add = "admin_add_passkey('x', $2, 'key', 0, '{}', 'label', null, $1, $3, 'ip', 'device')";
    assert.equal(await ask(add, [partnerSession, PARTNER, [OWNER]]), false);
    assert.equal(await ask(add, [partnerSession, OWNER, both]), false);
    const link = "admin_create_setup_link($2, 'hash', true, $1, $3, 'ip', 'device')";
    assert.equal(await ask(link, [partnerSession, PARTNER, OWNER]), false);
    assert.equal(await ask(link, [ownerSession, OWNER, OWNER]), false);
    const remove = "admin_remove_passkey($2, $3, $1, $4, $5, 'ip', 'device')";
    assert.equal(await ask(remove, [partnerSession, owner.passkey.id, OWNER, both, OWNER]), false);
    assert.equal(await ask(remove, [partnerSession, partner.passkey.id, PARTNER, both, OWNER]), false);
    assert.equal(await ask(remove, [ownerSession, partner.passkey.id, PARTNER, [PARTNER], OWNER]), false);
    assert.equal((await db.table("passkeys")).length, 2);
    assert.equal(await ask(remove, [ownerSession, partner.passkey.id, PARTNER, both, OWNER]), true);
  });

  test("a link that runs out while waiting for the lock is refused", { skip: !process.env.TEST_DATABASE_URL }, async () => {
    const { pool } = await import("@workspace/db");
    const Pool = pool.constructor as new (options: object) => typeof pool;
    const other = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const holder = await other.connect();
    await db.query("insert into admin_setup_links (token_hash, email, created_by, expires_at) values ('h', $1, 'test', clock_timestamp() + interval '300 milliseconds')", [OWNER]);
    await holder.query("begin; select pg_advisory_xact_lock(hashtext('admin-person:owner@example.com'))");
    const waiting = db.query("select admin_add_passkey('x', $1, 'key', 0, '{}', 'label', 'h', null, array[$1], 'ip', 'device') as answer", [OWNER]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    await holder.query("commit");
    assert.equal((await waiting).rows[0].answer, false);
    holder.release();
    await other.end();
  });

  test("asks for the passkey again after 10 minutes before any change", async () => {
    const owner = await signedIn(OWNER);
    await db.passMinutes(11);
    for (const attempt of [
      owner.call("security", { action: "link", email: PARTNER }),
      owner.call("security", { action: "remove", passkey: "x" }),
      owner.setUp(undefined, fakePasskey(ORIGIN)),
    ]) {
      const { status: code, body } = await attempt;
      assert.equal(code, 403);
      assert.equal(body.confirm, true);
    }
    await owner.signIn(owner.passkey);
    assert.equal(await status(owner.call("security", { action: "link", email: PARTNER })), 200);
  });

  test("two devices removing each other at once leave one passkey and its session", async () => {
    const owner = await signedIn(OWNER);
    const backup = fakePasskey(ORIGIN);
    assert.equal(await status(owner.setUp(undefined, backup)), 200);
    const laptop = browser();
    assert.equal(await status(laptop.signIn(backup)), 200);
    assert.equal(await status(owner.call("security", { action: "remove", passkey: owner.passkey.id })), 400);
    // The laptop's removal lands after the owner's was checked, before it is saved.
    justBefore("admin_remove_passkey", async () =>
      assert.equal(await status(laptop.call("security", { action: "remove", passkey: owner.passkey.id })), 200));
    assert.equal(await status(owner.call("security", { action: "remove", passkey: backup.id })), 409);
    assert.deepEqual((await db.table("passkeys")).map((passkey) => passkey.id), [backup.id]);
    assert.equal((await db.table("sessions")).length, 1);
  });
});

describe("password fallback", () => {
  const password = "correct horse battery";
  const turnOn = () => Object.assign(process.env, { ADMIN_PASSWORD: password, ADMIN_PASSWORD_SIGN_IN: "1" });

  test("is off unless switched on, whatever the password", async () => {
    process.env.ADMIN_PASSWORD = password;
    for (const value of [undefined, "", "0", "true"]) {
      if (value === undefined) delete process.env.ADMIN_PASSWORD_SIGN_IN;
      else process.env.ADMIN_PASSWORD_SIGN_IN = value;
      assert.equal(await status(browser().call("login/password", { email: OWNER, password })), 403);
      assert.equal((await browser().call("session")).body.passwordSignIn, false);
    }
    delete process.env.ADMIN_PASSWORD;
    process.env.ADMIN_PASSWORD_SIGN_IN = "1";
    assert.equal(await status(browser().call("login/password", { email: OWNER, password: "" })), 403);
  });

  test("opens the admin but never Security, setup links or passkeys, even for the owner", async () => {
    turnOn();
    const owner = browser();
    assert.equal((await owner.call("session")).body.passwordSignIn, true);
    assert.equal(await status(owner.call("login/password", { email: ` ${OWNER.toUpperCase()} `, password })), 200);
    assert.equal((await owner.call("session")).body.withPasskey, false);
    assert.equal(await status(owner.call("orders")), 200);
    assert.equal(await status(owner.call("security")), 403);
    for (const action of ["link", "reset", "remove"]) {
      assert.equal(await status(owner.call("security", { action, email: PARTNER, passkey: "x" })), 403);
    }
    assert.equal(await status(owner.setUp(undefined, fakePasskey(ORIGIN))), 403);
    // And the database refuses it too, without the API's checks.
    const { rows } = await db.query("select admin_acting_email($1, array[$2]) as answer", [hash(owner.jar.get(COOKIE)!), OWNER]);
    assert.equal(rows[0].answer, null);
    // Daily work still goes through during the switch.
    await db.passMinutes(11);
    assert.equal(await status(owner.call("products", {})), 200);
  });

  test("its sessions end the moment it is switched off", async () => {
    turnOn();
    const owner = browser();
    assert.equal(await status(owner.call("login/password", { email: OWNER, password })), 200);
    delete process.env.ADMIN_PASSWORD_SIGN_IN;
    assert.equal(await status(owner.call("orders")), 401);
    turnOn();
    assert.equal(await status(owner.call("orders")), 401);
  });

  test("answers every wrong guess the same way, and counts it toward the lockout", async () => {
    turnOn();
    const attacker = browser();
    for (const guess of [{ email: OWNER, password: "nope" }, { email: "stranger@example.com", password }, { password }, { email: [OWNER], password: [password] }, {}]) {
      const { status: code, body } = await attacker.call("login/password", guess);
      assert.equal(code, 401);
      assert.equal(body.error, "That email and password did not work. Please check both and try again.");
    }
    assert.equal(await status(attacker.call("login/password", { email: OWNER, password })), 429);
  });

  test("checks at most ten guesses from one address sent all at once", async () => {
    turnOn();
    const attacker = browser();
    const results = await Promise.all(Array.from({ length: 50 }, () => status(attacker.call("login/password", { email: OWNER, password: "nope" }))));
    assert.ok(results.filter((result) => result === 401).length <= 10);
  });
});

describe("the raw admin secret", () => {
  test("opens nothing, whatever the settings", async () => {
    Object.assign(process.env, { ADMIN_SECRET: "machine-secret", ADMIN_ACCEPT_LEGACY_KEY: "1" });
    for (const path of ["orders", "security", "../real/admin/orders"]) {
      assert.equal((await fetch(`${base}/${path}`, { headers: { "x-admin-key": "machine-secret" } })).status, 401, path);
    }
  });
});

describe("settings", () => {
  const ask = async (owner: Person, settings: Record<string, string>) => {
    const before = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]!]));
    Object.assign(process.env, settings);
    const headers = { "x-admin-proxy": process.env.ADMIN_PROXY_SECRET!, origin: process.env.ADMIN_ORIGIN! };
    const answers = [await status(owner.call("orders", undefined, headers)), await status(owner.call("login", {}, headers))];
    Object.assign(process.env, before);
    return answers;
  };

  test("nobody gets in until every setting is there and makes sense", async () => {
    const owner = await signedIn(OWNER);
    const wrong: Record<string, string>[] = [
      { ADMIN_ORIGIN: "" }, { ADMIN_ORIGIN: "http://shop.example" }, { ADMIN_ORIGIN: `${ORIGIN}/` },
      { ADMIN_ALLOWED_EMAIL_ADDRESSES: "" }, { ADMIN_OWNER_EMAIL: "" }, { ADMIN_OWNER_EMAIL: "stranger@example.com" },
      { ADMIN_PROXY_SECRET: "" }, { ADMIN_PROXY_SECRET: "short" },
      { ADMIN_RP_ID: "" }, { ADMIN_RP_ID: "evil.example" }, { ADMIN_RP_ID: "example" }, { ADMIN_RP_ID: "hop.example" },
      { ADMIN_RP_ID: "admin.shop.example" }, { ADMIN_RP_ID: ".shop.example" }, { ADMIN_RP_ID: ORIGIN },
      { ADMIN_ORIGIN: "https://ttd.vercel.app", ADMIN_RP_ID: "vercel.app" },
      { ADMIN_ORIGIN: "https://ttd.up.railway.app", ADMIN_RP_ID: "up.railway.app" },
    ];
    for (const settings of wrong) assert.deepEqual(await ask(owner, settings), [503, 503], JSON.stringify(settings));
    assert.deepEqual(await ask(owner, { ADMIN_ORIGIN: "https://ttd.vercel.app", ADMIN_RP_ID: "ttd.vercel.app" }), [200, 200]);
  });

  test("a passkey keeps working if the admin moves to a subdomain, and only on that address", async () => {
    const owner = await signedIn(OWNER);
    process.env.ADMIN_ORIGIN = "https://admin.shop.example";
    const moved = browser();
    const headers = { origin: process.env.ADMIN_ORIGIN };
    const signIn = async (origin: string) => {
      const start = await moved.call("login", {}, headers);
      return status(moved.call("login", { id: start.body.id, response: owner.passkey.get(start.body.options, { origin }) }, headers));
    };
    assert.equal(await signIn("https://shop.example"), 401);
    assert.equal(await signIn("https://admin.shop.example"), 200);
  });
});

describe("when something is broken", () => {
  test("refuses everyone when the database fails, without showing why", async () => {
    const owner = await signedIn(OWNER);
    console.error = () => {};
    db.beforeQuery(() => { throw new Error("secret detail"); });
    for (const attempt of [owner.call("orders"), owner.call("login", {}), owner.call("security"), owner.call("logout", {})]) {
      assert.deepEqual(await attempt, { status: 500, body: { error: "Something went wrong. Try again." } });
    }
  });

  test("still signs people in when the alert email fails", async () => {
    const owner = await signedIn(OWNER);
    console.error = () => {};
    resendUp = false;
    assert.equal(await status(browser().signIn(owner.passkey)), 200);
  });

  test("sends no alerts when they aren't set up", async () => {
    delete process.env.ADMIN_ALERT_FROM;
    const owner = await signedIn(OWNER);
    assert.equal(emails.length, 0);
    assert.equal((await owner.call("security")).body.alertsOn, false);
  });

  test("keeps Supabase's public and service roles out of every admin table and function", async () => {
    const { rows } = await db.query(`
      select role, kind, name from unnest(array['anon', 'authenticated', 'service_role']) role
      cross join (
        select 'table' as kind, oid, relname::text as name from pg_class where relname like 'admin\\_%' and relkind = 'r'
        union all select 'function', oid, proname::text from pg_proc where proname like 'admin\\_%'
      ) item
      where case kind when 'table' then has_table_privilege(role, oid, 'select, insert, update, delete') else has_function_privilege(role, oid, 'execute') end`);
    assert.deepEqual(rows, []);
    const tables = await db.query("select relname, relrowsecurity from pg_class where relname like 'admin\\_%' and relkind = 'r'");
    assert.equal(tables.rows.length, 6);
    assert.ok(tables.rows.every((table) => table.relrowsecurity));
  });
});
