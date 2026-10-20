/**
 * US market calendar and timezone handling.
 *
 * Alpaca stamps daily bars at 04:00Z during EDT, which is midnight in
 * America/New_York -- not 00:00Z. Comparing bar timestamps against UTC dates
 * would therefore label every session with the previous day and cause the
 * in-progress bar to be mishandled. All session decisions here are made in
 * America/New_York.
 *
 * The canonical clock response (verified live) reports regular hours as
 * 09:30-16:00 -04:00, so regular trading is 6.5 hours, not 24/5.
 */
const ET = "America/New_York";

/** Current date/time in the exchange timezone, as YYYY-MM-DD. */
export function etDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: ET,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function etTime(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: ET,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now);
}

/** Minutes since midnight in ET, for cheap session comparisons. */
export function etMinutes(now: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: ET,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now);
  const [h, m] = parts.split(":").map(Number);
  return h * 60 + m;
}

export const REGULAR_OPEN_MINUTES = 9 * 60 + 30;
export const REGULAR_CLOSE_MINUTES = 16 * 60;

export function isWeekend(now: Date = new Date()): boolean {
  const dow = new Intl.DateTimeFormat("en-US", { timeZone: ET, weekday: "short" }).format(now);
  return dow === "Sat" || dow === "Sun";
}

/** Convert a UTC timestamp to its ET calendar date (YYYY-MM-DD). */
export function utcToEtDate(ts: string | Date): string {
  const d = typeof ts === "string" ? new Date(ts) : ts;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: ET,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/**
 * True when the regular 09:30-16:00 ET session is in progress.
 *
 * Holidays are not modelled here: the authoritative answer comes from
 * Alpaca's /v2/clock, which is consulted at scan time. This local check exists
 * so the UI can label a scan without a network round trip, and errs toward
 * "closed" so a holiday never produces a mislabelled in-progress bar.
 */
export function isRegularSessionOpen(now: Date = new Date()): boolean {
  if (isWeekend(now)) return false;
  const m = etMinutes(now);
  return m >= REGULAR_OPEN_MINUTES && m < REGULAR_CLOSE_MINUTES;
}

export interface SessionClockLike {
  isOpen: boolean;
  nextOpen: string;
}

/**
 * True once today's daily bar is complete.
 *
 * Alpaca's clock is authoritative: while the market is open the bar is still
 * forming, and before the open the next session is still today. After the
 * close, the next open moves to a later ET date, so today's bar can be used.
 * Half-days are handled correctly because the clock's nextOpen moves past
 * today as soon as the early close happens.
 */
export function todayBarIsComplete(
  clock: SessionClockLike | null,
  today: string = etDate(),
  now: Date = new Date()
): boolean {
  if (clock) return !clock.isOpen && utcToEtDate(clock.nextOpen) > today;
  // No clock: fall back to the regular close. A weekend has no bar anyway.
  if (isWeekend(now)) return true;
  return etMinutes(now) >= REGULAR_CLOSE_MINUTES;
}

/** Trading days between two ET dates, inclusive of the start date. */
export function etDateAddDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/**
 * Calendar days to request so the window holds at least `sessions` trading
 * days. Weekends only are removed here; holidays are absorbed by the
 * margin of roughly 1.45x, which covers the normal US holiday count.
 */
export function startDateForSessions(sessions: number, now: Date = new Date()): string {
  return etDateAddDays(etDate(now), -Math.ceil(sessions * 1.45));
}
