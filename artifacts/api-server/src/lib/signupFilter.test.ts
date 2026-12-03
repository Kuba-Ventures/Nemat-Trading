import { test } from "node:test";
import assert from "node:assert/strict";
import { botSignupReason } from "./signupFilter";

// Made-up addresses in the same shapes as the real sign-ups.

test("Gmail dot-trick sign-ups are dropped", () => {
  for (const email of [
    "q.w.e.r.ty.ui.o.42@gmail.com",
    "z.ab.cdef7.61@gmail.com",
    "lo.r.e.mi.p.s.u.m.3.3@googlemail.com",
    "D.O.L.O.R.SIT.9@Gmail.com",
  ]) {
    assert.equal(botSignupReason(email, ""), "gmail_dot_trick", email);
  }
});

test("Real-looking sign-ups get through", () => {
  for (const email of [
    "jane.doe@gmail.com",
    "first.m.last@gmail.com",
    "janedoe88@gmail.com",
    "jane_d@yahoo.com",
    "a.b.c.d@company.com",
  ]) {
    assert.equal(botSignupReason(email, undefined), null, email);
  }
});

test("A filled hidden field is a bot, whatever the email", () => {
  assert.equal(botSignupReason("janedoe88@gmail.com", "https://spam.example"), "hidden_field");
  assert.equal(botSignupReason("janedoe88@gmail.com", "   "), null);
  assert.equal(botSignupReason("janedoe88@gmail.com", 42), null);
});
