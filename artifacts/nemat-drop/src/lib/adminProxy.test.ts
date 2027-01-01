// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../../api/admin-proxy";
import vercel from "../../vercel.json";

const API = "https://api.example";
const sent = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();
const ask = (to: string, init: RequestInit = {}) =>
  (init.method === "POST" ? POST : GET)(new Request(`https://shop.example/api/admin-proxy?to=${encodeURIComponent(to)}`, init));

beforeEach(() => {
  vi.stubEnv("ADMIN_PROXY_SECRET", "proof");
  vi.stubEnv("VITE_API_URL", API);
  vi.stubGlobal("fetch", sent);
  sent.mockReset().mockImplementation(async () => Response.json({ ok: true }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("admin proxy", () => {
  it("passes an admin call on with its proof and the visitor's real address", async () => {
    await ask("/api/admin/metrics?range=7d&fresh=1", {
      method: "POST",
      body: "{}",
      headers: {
        cookie: "a=b", origin: "https://shop.example", "content-type": "application/json", "x-real-ip": "203.0.113.9",
        "x-admin-proxy": "forged", "x-admin-client-ip": "1.1.1.1", "x-forwarded-for": "1.1.1.1", "x-admin-key": "key", authorization: "Bearer x",
      },
    });
    const [url, init] = sent.mock.calls[0];
    expect(String(url)).toBe(`${API}/api/admin/metrics?range=7d&fresh=1`);
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      cookie: "a=b", origin: "https://shop.example", "content-type": "application/json",
      "x-admin-proxy": "proof", "x-admin-client-ip": "203.0.113.9",
    });
    expect(init.redirect).toBe("manual");
  });

  it("refuses every other path and host", async () => {
    for (const to of [
      "", "/", "/api/checkout", "/api/agent/products", "/api/webhooks/stripe", "/api/admin", "/api/administrator/x",
      "/api/admin/../checkout", "/api/admin/%2e%2e/checkout", "/api/admin/..\\checkout", "https://evil.example/api/admin/orders",
      "//evil.example/api/admin/orders", "/api/../../admin/orders", "@evil.example/api/admin/orders", "/api/remove-background/x",
    ]) {
      expect((await ask(to)).status, to).toBe(404);
    }
    expect(sent).not.toHaveBeenCalled();
  });

  it("returns the API's answer and cookies, never cached, without its other headers", async () => {
    const answer = Response.json({ error: "no" }, { status: 429, headers: { "retry-after": "9", "access-control-allow-origin": "*", "x-powered-by": "x" } });
    answer.headers.append("set-cookie", "a=1; Path=/");
    answer.headers.append("set-cookie", "b=2; Path=/");
    sent.mockResolvedValue(answer);
    const back = await ask("/api/admin/session");
    expect(back.status).toBe(429);
    expect(back.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(back.headers.get("retry-after")).toBe("9");
    expect(back.headers.get("cache-control")).toBe("no-store");
    expect(back.headers.get("access-control-allow-origin")).toBeNull();
    expect(await back.json()).toEqual({ error: "no" });
  });

  it("answers 502 without JSON when the API is down, and 503 when not set up", async () => {
    sent.mockRejectedValue(new Error("internal address"));
    const down = await ask("/api/admin/dependency-health");
    expect(down.status).toBe(502);
    expect(await down.text()).toBe("The API didn't answer.");
    vi.stubEnv("ADMIN_PROXY_SECRET", "");
    expect((await ask("/api/admin/orders")).status).toBe(503);
  });
});

it("keeps outside scripts, frames and window access off every admin page", () => {
  const rule = vercel.headers.find(({ source }) => source === "/admin(.*)")!;
  const value = (name: string) => rule.headers.find(({ key }) => key === name)!.value;
  expect(value("Content-Security-Policy")).toMatch(/default-src 'none'; script-src 'self'; .*frame-ancestors 'none'/);
  expect(value("Cross-Origin-Opener-Policy")).toBe("same-origin");
});
