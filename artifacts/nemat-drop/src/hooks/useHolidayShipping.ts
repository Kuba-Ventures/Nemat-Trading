import { useEffect, useState } from "react";

const API_URL = import.meta.env.VITE_API_URL ?? "";

// Mirrors GET /api/shipping/holiday (api-server src/lib/holidayShipping.ts).
export type HolidayShipping = {
  active: boolean;
  notice: string | null;
  shipsFromLabel: string | null;
};

// One fetch per page load, shared by the buy bar and checkout. The window
// moves in days, so there's no need to poll.
let cached: HolidayShipping | null = null;
let pending: Promise<HolidayShipping | null> | null = null;

function load(): Promise<HolidayShipping | null> {
  if (!API_URL) return Promise.resolve(null);
  pending ??= fetch(`${API_URL}/api/shipping/holiday`)
    .then((res) => (res.ok ? (res.json() as Promise<HolidayShipping>) : null))
    .then((data) => (cached = data))
    .catch(() => null);
  return pending;
}

/** The notice to show while the holiday shipping window is on, else null. */
export function useHolidayNotice(): string | null {
  const [status, setStatus] = useState<HolidayShipping | null>(cached);
  useEffect(() => {
    let live = true;
    load().then((s) => live && setStatus(s));
    return () => {
      live = false;
    };
  }, []);
  return status?.active && status.notice ? status.notice : null;
}
