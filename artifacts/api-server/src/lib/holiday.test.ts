import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_HOLIDAY_WINDOW,
  formatHolidayRange,
  holidayAlertLine,
  holidayLateAfter,
  holidayPill,
  holidayShipDate,
  holidayWindow,
  isHolidayOrder,
} from "./holiday";

const W = DEFAULT_HOLIDAY_WINDOW;

test("holiday window edges, in New York time", () => {
  assert.equal(isHolidayOrder(new Date("2026-12-19T23:59:00-05:00"), W), false);
  assert.equal(isHolidayOrder(new Date("2026-12-19T23:59:59.999-05:00"), W), false);
  assert.equal(isHolidayOrder(new Date("2026-12-20T00:00:00-05:00"), W), true);
  assert.equal(isHolidayOrder(new Date("2026-12-22T15:30:00-05:00"), W), true);
  assert.equal(isHolidayOrder(new Date("2026-12-25T23:59:00-05:00"), W), true);
  assert.equal(isHolidayOrder(new Date("2026-12-25T23:59:59.500-05:00"), W), true);
  assert.equal(isHolidayOrder(new Date("2026-12-26T00:00:00-05:00"), W), false);
});

test("UTC timestamps are judged by the New York date", () => {
  // Dec 20 03:00 UTC is still Dec 19 22:00 in New York.
  assert.equal(isHolidayOrder(new Date("2026-12-20T03:00:00Z"), W), false);
  // Dec 26 04:30 UTC is still Dec 25 23:30 in New York.
  assert.equal(isHolidayOrder(new Date("2026-12-26T04:30:00Z"), W), true);
});

test("ship date is Dec 26 00:00 ET, late alert resumes Dec 29 00:00 ET", () => {
  assert.equal(holidayShipDate(W).toISOString(), new Date("2026-12-26T00:00:00-05:00").toISOString());
  assert.equal(holidayLateAfter(W).toISOString(), new Date("2026-12-29T00:00:00-05:00").toISOString());
});

test("pill and sales alert copy", () => {
  const inside = new Date("2026-12-21T10:00:00-05:00");
  const outside = new Date("2026-12-27T10:00:00-05:00");
  assert.equal(holidayPill(inside, W), "Holiday order, ships Dec 26");
  assert.equal(holidayPill(outside, W), null);
  assert.equal(holidayAlertLine(inside, W), "Holiday order: placed during the Dec 20–25 break, ships Dec 26.");
  assert.equal(holidayAlertLine(outside, W), null);
});

test("env overrides the window; bad or reversed values fall back to the default", () => {
  const w = holidayWindow({ HOLIDAY_START: "2027-12-30T00:00:00-05:00", HOLIDAY_END: "2028-01-02T23:59:59-05:00" });
  assert.equal(formatHolidayRange(w), "Dec 30–Jan 2");
  assert.equal(holidayPill(new Date("2028-01-01T12:00:00-05:00"), w), "Holiday order, ships Jan 3");
  assert.deepEqual(holidayWindow({}), W);
  assert.deepEqual(holidayWindow({ HOLIDAY_START: "nope", HOLIDAY_END: "2026-12-25T23:59:59-05:00" }), W);
  assert.deepEqual(holidayWindow({ HOLIDAY_START: "2026-12-26T00:00:00-05:00", HOLIDAY_END: "2026-12-20T00:00:00-05:00" }), W);
});
