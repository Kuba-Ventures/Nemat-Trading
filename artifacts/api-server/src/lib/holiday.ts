// Holiday break: Shawn is away, so orders placed in the window can't ship until
// the day after it ends. Pure functions, no DB or network. Derived from the
// order's created time, so there's no schema change.
//
// Defaults: Dec 20, 2026 00:00 to Dec 25, 2026 23:59:59 America/New_York, ships
// Dec 26. Override with HOLIDAY_START and HOLIDAY_END (ISO timestamps with an
// offset, e.g. 2026-12-20T00:00:00-05:00). The end is inclusive to the second.

export type HolidayWindow = {
  start: Date;
  /** Last second of the break, inclusive. */
  end: Date;
};

const TZ = "America/New_York";
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_HOLIDAY_WINDOW: HolidayWindow = {
  start: new Date("2026-12-20T00:00:00-05:00"),
  end: new Date("2026-12-25T23:59:59-05:00"),
};

/** Days after ship-out before an unshipped holiday order counts as late. */
export const HOLIDAY_LATE_AFTER_DAYS = 3;

function parse(s: string | undefined): Date | null {
  if (!s || !s.trim()) return null;
  const d = new Date(s.trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The configured window, from env when both values are valid, else the default. */
export function holidayWindow(env: Record<string, string | undefined> = process.env): HolidayWindow {
  const start = parse(env.HOLIDAY_START);
  const end = parse(env.HOLIDAY_END);
  if (start && end && start.getTime() <= end.getTime()) return { start, end };
  return DEFAULT_HOLIDAY_WINDOW;
}

/** True when the order was placed during the break. */
export function isHolidayOrder(createdAt: Date, w: HolidayWindow = holidayWindow()): boolean {
  const t = createdAt.getTime();
  // The end is inclusive through its whole second (23:59:59.999).
  const endExclusive = Math.floor(w.end.getTime() / 1000) * 1000 + 1000;
  return t >= w.start.getTime() && t < endExclusive;
}

/** First moment orders can ship again: the second after the break ends (Dec 26 00:00 ET). */
export function holidayShipDate(w: HolidayWindow = holidayWindow()): Date {
  return new Date(Math.floor(w.end.getTime() / 1000) * 1000 + 1000);
}

/** When the late alert may fire again for a holiday order: 3 days after ship-out (Dec 29 00:00 ET). */
export function holidayLateAfter(w: HolidayWindow = holidayWindow()): Date {
  return new Date(holidayShipDate(w).getTime() + HOLIDAY_LATE_AFTER_DAYS * DAY_MS);
}

function monthDay(d: Date): { month: string; day: string } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric" }).formatToParts(d);
  return {
    month: parts.find((p) => p.type === "month")?.value ?? "",
    day: parts.find((p) => p.type === "day")?.value ?? "",
  };
}

/** "Dec 26", in New York time. */
export function formatShipDay(d: Date): string {
  const { month, day } = monthDay(d);
  return `${month} ${day}`;
}

/** "Dec 20–25", or "Dec 30–Jan 2" across months. */
export function formatHolidayRange(w: HolidayWindow = holidayWindow()): string {
  const a = monthDay(w.start);
  const b = monthDay(w.end);
  return a.month === b.month ? `${a.month} ${a.day}–${b.day}` : `${a.month} ${a.day}–${b.month} ${b.day}`;
}

/** Admin pill text, or null for a normal order: "Holiday order, ships Dec 26". */
export function holidayPill(createdAt: Date, w: HolidayWindow = holidayWindow()): string | null {
  return isHolidayOrder(createdAt, w) ? `Holiday order, ships ${formatShipDay(holidayShipDate(w))}` : null;
}

/** Sales alert line, or null: "Holiday order: placed during the Dec 20–25 break, ships Dec 26." */
export function holidayAlertLine(createdAt: Date, w: HolidayWindow = holidayWindow()): string | null {
  if (!isHolidayOrder(createdAt, w)) return null;
  return `Holiday order: placed during the ${formatHolidayRange(w)} break, ships ${formatShipDay(holidayShipDate(w))}.`;
}
