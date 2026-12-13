import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HOLIDAY_METADATA_KEY,
  holidayNotice,
  holidayStatus,
  holidayWindowFromEnv,
  isInHolidayWindow,
  sessionHasHolidayDelay,
  shipsFromLabel,
  wallTimeToDate,
} from "./holidayShipping";

const W = holidayWindowFromEnv({})!;
// Pacific is UTC-8 in December, so Dec 20 00:00 PT is Dec 20 08:00 UTC.
const at = (iso: string) => new Date(iso);

test("defaults: Dec 20 00:00 to Dec 25 23:59 Pacific, ships Dec 26", () => {
  assert.equal(W.timeZone, "America/Los_Angeles");
  assert.equal(W.start.toISOString(), "2026-12-20T08:00:00.000Z");
  assert.equal(W.end.toISOString(), "2026-12-26T08:00:00.000Z");
  assert.equal(W.shipsFrom, "2026-12-26");
  assert.equal(shipsFromLabel(W), "Dec 26");
});

test("outside the window: well before and well after", () => {
  assert.equal(isInHolidayWindow(at("2026-12-12T18:00:00Z"), W), false);
  assert.equal(isInHolidayWindow(at("2027-01-05T18:00:00Z"), W), false);
});

test("inside the window", () => {
  assert.equal(isInHolidayWindow(at("2026-12-22T20:00:00Z"), W), true);
  assert.equal(isInHolidayWindow(at("2026-12-25T12:00:00Z"), W), true);
});

test("start boundary: Dec 19 23:59:59 PT is out, Dec 20 00:00 PT is in", () => {
  assert.equal(isInHolidayWindow(at("2026-12-20T07:59:59.999Z"), W), false);
  assert.equal(isInHolidayWindow(at("2026-12-20T08:00:00.000Z"), W), true);
});

test("end boundary: Dec 25 23:59:59 PT is in, Dec 26 00:00 PT is out", () => {
  assert.equal(isInHolidayWindow(at("2026-12-26T07:59:59.999Z"), W), true);
  assert.equal(isInHolidayWindow(at("2026-12-26T08:00:00.000Z"), W), false);
});

test("an East Coast evening on Dec 19 is still before the Pacific start", () => {
  // 11:30 PM ET Dec 19 = 8:30 PM PT Dec 19.
  assert.equal(isInHolidayWindow(at("2026-12-20T04:30:00Z"), W), false);
});

test("notice copy matches the brief, with no em dashes", () => {
  const n = holidayNotice(W);
  assert.equal(n, "Holiday shipping: orders placed Dec 20 to 25 ship starting Dec 26.");
  assert.ok(!n.includes("\u2014"));
});

test("a window spanning months names both months", () => {
  const w = holidayWindowFromEnv({
    HOLIDAY_DELAY_START: "2027-12-28T00:00",
    HOLIDAY_DELAY_END: "2028-01-02T23:59",
    HOLIDAY_DELAY_SHIPS_FROM: "2028-01-03",
  })!;
  assert.equal(holidayNotice(w), "Holiday shipping: orders placed Dec 28 to Jan 2 ship starting Jan 3.");
});

test("env overrides, including another time zone", () => {
  const w = holidayWindowFromEnv({
    HOLIDAY_DELAY_START: "2027-12-20T00:00",
    HOLIDAY_DELAY_END: "2027-12-25T23:59",
    HOLIDAY_DELAY_SHIPS_FROM: "2027-12-27",
    HOLIDAY_DELAY_TZ: "America/New_York",
  })!;
  assert.equal(w.start.toISOString(), "2027-12-20T05:00:00.000Z");
  assert.equal(w.end.toISOString(), "2027-12-26T05:00:00.000Z");
  assert.equal(shipsFromLabel(w), "Dec 27");
});

test("off, bad dates, bad zone and a backwards window all disable it", () => {
  assert.equal(holidayWindowFromEnv({ HOLIDAY_DELAY_START: "off" }), null);
  assert.equal(holidayWindowFromEnv({ HOLIDAY_DELAY_START: "Dec 20" }), null);
  assert.equal(holidayWindowFromEnv({ HOLIDAY_DELAY_TZ: "Mars/Olympus" }), null);
  assert.equal(holidayWindowFromEnv({ HOLIDAY_DELAY_END: "2026-12-01T00:00" }), null);
  assert.equal(isInHolidayWindow(at("2026-12-22T20:00:00Z"), null), false);
});

test("wall time converts across a DST change", () => {
  // March 8 2026 is spring-forward in the US: 03:00 PDT = 10:00 UTC.
  assert.equal(wallTimeToDate("2026-03-08T03:00", "America/Los_Angeles")!.toISOString(), "2026-03-08T10:00:00.000Z");
  assert.equal(wallTimeToDate("2026-07-01", "America/Los_Angeles")!.toISOString(), "2026-07-01T07:00:00.000Z");
});

test("status: active only inside, always carries the notice", () => {
  const before = holidayStatus(at("2026-12-12T18:00:00Z"), W);
  assert.equal(before.active, false);
  assert.equal(before.shipsFromLabel, "Dec 26");
  assert.equal(holidayStatus(at("2026-12-21T18:00:00Z"), W).active, true);
  const off = holidayStatus(at("2026-12-21T18:00:00Z"), null);
  assert.equal(off.active, false);
  assert.equal(off.notice, null);
});

test("session flag: metadata or creation time inside the window", () => {
  const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  assert.equal(sessionHasHolidayDelay({ created: sec("2026-12-21T18:00:00Z"), metadata: {} }, W), true);
  assert.equal(sessionHasHolidayDelay({ created: sec("2026-12-12T18:00:00Z"), metadata: {} }, W), false);
  assert.equal(
    sessionHasHolidayDelay({ created: sec("2026-12-12T18:00:00Z"), metadata: { [HOLIDAY_METADATA_KEY]: "1" } }, W),
    true,
  );
  assert.equal(sessionHasHolidayDelay({ created: sec("2026-12-21T18:00:00Z"), metadata: null }, null), false);
});
