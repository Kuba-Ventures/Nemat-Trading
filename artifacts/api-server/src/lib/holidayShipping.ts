/**
 * Holiday shipping window: dates the owner can't ship. Sales stay open, but
 * orders placed inside the window are flagged and buyers are told when they
 * ship. Config is env driven so the same code covers next year:
 *
 *   HOLIDAY_DELAY_START       first moment of the window, wall time   (default 2026-12-20T00:00)
 *   HOLIDAY_DELAY_END         last minute of the window, wall time    (default 2026-12-25T23:59)
 *   HOLIDAY_DELAY_SHIPS_FROM  first ship date, YYYY-MM-DD             (default 2026-12-26)
 *   HOLIDAY_DELAY_TZ          IANA zone for all three                 (default America/Los_Angeles)
 *
 * Set HOLIDAY_DELAY_START=off to turn the window off. The end is inclusive
 * through the whole END minute, so 23:59 means "until midnight".
 */

export type HolidayWindow = {
  start: Date; // inclusive
  end: Date; // exclusive (one minute after HOLIDAY_DELAY_END)
  shipsFrom: string; // YYYY-MM-DD in timeZone
  timeZone: string;
};

export type HolidayStatus = {
  active: boolean;
  start: string | null;
  end: string | null;
  shipsFrom: string | null;
  shipsFromLabel: string | null;
  timeZone: string | null;
  notice: string | null;
};

export const DEFAULT_HOLIDAY_ENV = {
  start: "2026-12-20T00:00",
  end: "2026-12-25T23:59",
  shipsFrom: "2026-12-26",
  timeZone: "America/Los_Angeles",
} as const;

const MINUTE_MS = 60 * 1000;
const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/;

/** Offset (ms) of `timeZone` from UTC at `instant`, e.g. -8h for Pacific in December. */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** "2026-12-20T00:00" read as wall time in `timeZone`, as a real instant. Null if unparseable. */
export function wallTimeToDate(value: string, timeZone: string): Date | null {
  const m = WALL_TIME.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00"] = m;
  const guess = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  if (Number.isNaN(guess)) return null;
  try {
    // Two passes so a DST change between the guess and the answer is still exact.
    let t = guess - zoneOffsetMs(guess, timeZone);
    t = guess - zoneOffsetMs(t, timeZone);
    return new Date(t);
  } catch {
    return null; // unknown time zone
  }
}

type HolidayEnv = Partial<Record<"HOLIDAY_DELAY_START" | "HOLIDAY_DELAY_END" | "HOLIDAY_DELAY_SHIPS_FROM" | "HOLIDAY_DELAY_TZ", string>>;

/** The configured window, or null when it's switched off or misconfigured. */
export function holidayWindowFromEnv(env: HolidayEnv = process.env): HolidayWindow | null {
  const rawStart = env.HOLIDAY_DELAY_START?.trim() || DEFAULT_HOLIDAY_ENV.start;
  if (rawStart.toLowerCase() === "off") return null;
  const rawEnd = env.HOLIDAY_DELAY_END?.trim() || DEFAULT_HOLIDAY_ENV.end;
  const shipsFrom = env.HOLIDAY_DELAY_SHIPS_FROM?.trim() || DEFAULT_HOLIDAY_ENV.shipsFrom;
  const timeZone = env.HOLIDAY_DELAY_TZ?.trim() || DEFAULT_HOLIDAY_ENV.timeZone;

  const start = wallTimeToDate(rawStart, timeZone);
  const endMinute = wallTimeToDate(rawEnd, timeZone);
  const shipsFromDate = /^\d{4}-\d{2}-\d{2}$/.test(shipsFrom) ? wallTimeToDate(shipsFrom, timeZone) : null;
  if (!start || !endMinute || !shipsFromDate || endMinute.getTime() < start.getTime()) {
    console.warn("[holiday] window misconfigured, treating as off", { rawStart, rawEnd, shipsFrom, timeZone });
    return null;
  }
  return { start, end: new Date(endMinute.getTime() + MINUTE_MS), shipsFrom, timeZone };
}

export function isInHolidayWindow(at: Date, window: HolidayWindow | null): boolean {
  if (!window) return false;
  const t = at.getTime();
  return t >= window.start.getTime() && t < window.end.getTime();
}

const monthDay = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(d);

/** "Dec 26" for a YYYY-MM-DD ship date. */
export function shipsFromLabel(window: HolidayWindow): string {
  // Noon avoids any chance of the date slipping a day at a zone edge.
  const [y, m, d] = window.shipsFrom.split("-").map(Number);
  return monthDay(new Date(Date.UTC(y, m - 1, d, 12)), "UTC");
}

/** "Holiday shipping: orders placed Dec 20 to 25 ship starting Dec 26." */
export function holidayNotice(window: HolidayWindow): string {
  const first = monthDay(window.start, window.timeZone);
  const last = monthDay(new Date(window.end.getTime() - MINUTE_MS), window.timeZone);
  const [firstMonth] = first.split(" ");
  const [lastMonth, lastDay] = last.split(" ");
  const range = first === last ? first : firstMonth === lastMonth ? `${first} to ${lastDay}` : `${first} to ${last}`;
  return `Holiday shipping: orders placed ${range} ship starting ${shipsFromLabel(window)}.`;
}

export function holidayStatus(now: Date, window: HolidayWindow | null = holidayWindowFromEnv()): HolidayStatus {
  if (!window) {
    return { active: false, start: null, end: null, shipsFrom: null, shipsFromLabel: null, timeZone: null, notice: null };
  }
  return {
    active: isInHolidayWindow(now, window),
    start: window.start.toISOString(),
    end: window.end.toISOString(),
    shipsFrom: window.shipsFrom,
    shipsFromLabel: shipsFromLabel(window),
    timeZone: window.timeZone,
    notice: holidayNotice(window),
  };
}

/** Stripe metadata key set at checkout for an order placed in the window. */
export const HOLIDAY_METADATA_KEY = "holiday_delay";

/**
 * Whether a Stripe Checkout Session counts as a holiday-delay order: flagged at
 * checkout, or created inside the window (covers backfills and old sessions).
 */
export function sessionHasHolidayDelay(
  session: { created: number; metadata?: Record<string, string> | null },
  window: HolidayWindow | null = holidayWindowFromEnv(),
): boolean {
  if (session.metadata?.[HOLIDAY_METADATA_KEY] === "1") return true;
  return isInHolidayWindow(new Date(session.created * 1000), window);
}
