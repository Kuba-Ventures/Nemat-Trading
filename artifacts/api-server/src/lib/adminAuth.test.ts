import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { checkAdminPassword, isMachineKey } from "./adminAuth";

beforeEach(() => {
  process.env.ADMIN_SECRET = "test-secret";
  process.env.ADMIN_PASSWORD = "correct horse";
  delete process.env.ADMIN_ACCEPT_LEGACY_KEY;
});

test("the raw ADMIN_SECRET works only while ADMIN_ACCEPT_LEGACY_KEY=1", () => {
  assert.equal(isMachineKey("test-secret"), false);
  process.env.ADMIN_ACCEPT_LEGACY_KEY = "1";
  assert.equal(isMachineKey("test-secret"), true);
  assert.equal(isMachineKey("wrong"), false);
  assert.equal(isMachineKey(undefined), false);
  delete process.env.ADMIN_SECRET;
  assert.equal(isMachineKey(""), false);
});

test("password check is exact and fails closed without ADMIN_PASSWORD", () => {
  assert.equal(checkAdminPassword("correct horse"), true);
  assert.equal(checkAdminPassword("correct horse "), false);
  assert.equal(checkAdminPassword(undefined), false);
  delete process.env.ADMIN_PASSWORD;
  assert.equal(checkAdminPassword(""), false);
});
