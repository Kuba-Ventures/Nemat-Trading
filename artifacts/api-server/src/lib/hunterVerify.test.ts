import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyHunterResponse, verifyWithHunter } from "./hunterVerify";

test("Hunter: only invalid and disposable addresses are rejected", () => {
  assert.equal(classifyHunterResponse(200, { data: { status: "valid", result: "deliverable" } }), "ok");
  assert.equal(classifyHunterResponse(200, { data: { status: "webmail", result: "deliverable" } }), "ok");
  assert.equal(classifyHunterResponse(200, { data: { status: "accept_all", result: "risky" } }), "ok");
  assert.equal(classifyHunterResponse(200, { data: { status: "unknown", result: "risky" } }), "ok");
  assert.equal(classifyHunterResponse(200, { data: { status: "invalid", result: "undeliverable" } }), "invalid");
  assert.equal(classifyHunterResponse(200, { data: { status: "disposable" } }), "disposable");
  assert.equal(classifyHunterResponse(200, { data: { status: "webmail", disposable: true } }), "disposable");
});

test("Hunter: still verifying, out of credits or down lets the sign-up through", () => {
  assert.equal(classifyHunterResponse(202, { data: { status: "invalid" } }), "ok");
  assert.equal(classifyHunterResponse(429, null), "ok");
  assert.equal(classifyHunterResponse(500, null), "ok");
  assert.equal(classifyHunterResponse(200, null), "ok");
});

test("Hunter is off without a key", async () => {
  const savedKey = process.env.HUNTER_API_KEY;
  delete process.env.HUNTER_API_KEY;
  assert.equal(await verifyWithHunter("anyone@example.com"), "ok");
  if (savedKey !== undefined) process.env.HUNTER_API_KEY = savedKey;
});
