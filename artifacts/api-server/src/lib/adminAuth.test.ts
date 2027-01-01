import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { checkAdminPassword } from "./adminAuth";

beforeEach(() => {
  process.env.ADMIN_PASSWORD = "correct horse";
});

test("password check is exact and fails closed without ADMIN_PASSWORD", () => {
  assert.equal(checkAdminPassword("correct horse"), true);
  assert.equal(checkAdminPassword("correct horse "), false);
  assert.equal(checkAdminPassword(undefined), false);
  delete process.env.ADMIN_PASSWORD;
  assert.equal(checkAdminPassword(""), false);
});
