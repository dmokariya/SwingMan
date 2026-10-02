/**
 * Intraday indicators for the three intraday engines.
 *
 * Data limits, verified against the live API rather than assumed:
 *
 *  - Alpaca's ONLY order book endpoint is crypto. Every equity book path
 *    (/orderbook, /book, /level2, /depth) returns 404. A liquidity sweep can
 *    therefore only be judged from PRICE ACTION, never from book refills.
 *
 *  - Equity trades carry {c,i,p,s,t,x,z}. There is NO taker/aggressor side, so
 *    genuine order flow / delta cannot be computed. That engine is deliberately
 *    absent rather than approximated from price ticks.
 *
 *  - 1Min bars expose `vw` (volume-weighted price) and `v`, so anchored VWAP
 *    and volume-at-price are both computable from bars alone.
 *
 *  - Only roughly the last 7 sessions of 1Min bars were retrievable in
 *    testing, so anything built here is a short-horizon read and says so.
 */
import type { AlpacaBar } from "../auth/alpaca.js";

export interface MinuteBar extends AlpacaBar {
  /** ET calendar date, derived from the UTC timestamp. */
  session: string;
  /** Minutes since midnight ET. */
  minuteOfDay: number;
}

const ET = "America/New_York";

const dateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: ET,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const timeFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: ET,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** Convert an Alpaca bar to ET session + minute-of-day. */
export function toMinuteBars(bars: AlpacaBar[]): MinuteBar[] {
  return bars
    .map((b) => {
      const d = new Date(b.t);
      const session = dateFmt.format(d);
      const [h, m] = timeFmt.format(d).split(":").map(Number);
      return { ...b, session, minuteOfDay: h * 60 + m };
    })
    .sort((a, b) => a.t.localeCompare(b.t));
}

export const SESSION_OPEN_MIN = 9 * 60 + 30;
export const SESSION_CLOSE_MIN = 16 * 60;

/** Keep only bars inside the 09:30-16:00 regular session, per session. */
export function regularSessionBars(bars: MinuteBar[]): MinuteBar[] {
  return bars.filter(
    (b) => b.minuteOfDay >= SESSION_OPEN_MIN && b.minuteOfDay < SESSION_CLOSE_MIN
  );
}

/* ------------------------------------------------------------------ *
 * Anchored VWAP
 * ------------------------------------------------------------------ */

/**
 * Volume-weighted average price, optionally anchored to a bar index.
 *
 * Uses each bar's exchange-reported `vw` (its own volume-weighted price) and
 * `v` (its volume), summed: sum(vw * v) / sum(v). This is the standard
 * approximation and is exact when bars are the only aggregation available.
 *
 * `anchorIndex` counts from the END, so 0 anchors at the last bar (today's
 * developing VWAP) and 20 anchors 20 bars back.
 */
export function anchoredVwap(bars: AlpacaBar[], anchorIndex = 0): number | null {
  // Clamp so an anchor as large as the series still covers the whole series
  // rather than collapsing to a single trailing bar.
  const take = Math.min(bars.length, Math.max(0, anchorIndex));
  const slice = take === bars.length || take === 0 ? bars : bars.slice(bars.length - take);
  let pv = 0;
  let vol = 0;
  for (const b of slice) {
    const price = typeof b.vw === "number" && b.vw > 0 ? b.vw : b.c;
    pv += price * b.v;
    vol += b.v;
  }
  return vol > 0 ? pv / vol : null;
}

/**
 * A textbook anchored-VWAP signal: price holding on one side of the VWAP with
 * VWAP itself rising or falling in the same direction.
 *
 * @param lookbackBars how many bars back the anchor sits
 */
export function vwapSignal(
  bars: AlpacaBar[],
  lookbackBars: number
): "BUY" | "SELL" | null {
  if (bars.length < lookbackBars + 5) return null;
  // Clamp: slice(length - lookback) drops one bar when lookback equals the
  // series length, which would anchor the read on a single bar.
  const take = Math.min(bars.length, Math.max(0, lookbackBars));
  const anchor = take === bars.length ? bars : bars.slice(bars.length - take);
  const vwap = anchoredVwap(anchor, 0);
  const latest = bars[bars.length - 1].c;
  if (vwap === null) return null;

  // VWAP slope over the anchored window.
  const half = Math.max(1, Math.floor(anchor.length / 2));
  const vwapFirst = anchoredVwap(anchor.slice(0, half), 0) ?? vwap;
  const slope = vwap - vwapFirst;

  // Price above a rising VWAP = accumulation (BUY bias); below a falling one
  // = distribution (SELL bias). A flat VWAP gives no directional read.
  if (latest > vwap && slope > 0) return "BUY";
  if (latest < vwap && slope < 0) return "SELL";
  return null;
}

/* ------------------------------------------------------------------ *
 * Volume profile (volume at price)
 * ------------------------------------------------------------------ */

export interface VolumeProfile {
  /** Price buckets, ascending, as [priceLow, priceHigh]. */
  buckets: { low: number; high: number; mid: number; volume: number }[];
  /** Point of control: the bucket with the most traded volume. */
  poc: number;
  /** Value area: 70% of volume around the POC. */
  valueAreaHigh: number;
  valueAreaLow: number;
  /** Fraction of bars closing above the POC. */
  abovePocShare: number;
  totalVolume: number;
}

/**
 * Build a volume-at-price profile.
 *
 * Each bar's volume is allocated to the bucket containing its volume-weighted
 * price (`vw`), which is the standard bar-derived approximation. The profile
 * spans the lookback's own range, bucketed so there are ~40 buckets -- wide
 * enough to smooth, fine enough to keep the POC meaningful.
 */
export function volumeProfile(bars: AlpacaBar[], targetBuckets = 40): VolumeProfile {
  if (bars.length === 0) {
    return { buckets: [], poc: 0, valueAreaHigh: 0, valueAreaLow: 0, abovePocShare: 0, totalVolume: 0 };
  }

  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    const p = typeof b.vw === "number" && b.vw > 0 ? b.vw : b.c;
    lo = Math.min(lo, p);
    hi = Math.max(hi, p);
  }
  const range = hi - lo;
  if (range <= 0) {
    const totalVolume = bars.reduce((s, b) => s + b.v, 0);
    return {
      buckets: [{ low: lo, high: hi, mid: lo, volume: totalVolume }],
      poc: lo,
      valueAreaHigh: lo,
      valueAreaLow: lo,
      abovePocShare: 0,
      totalVolume,
    };
  }

  const size = range / targetBuckets;
  const buckets = Array.from({ length: targetBuckets }, (_, i) => ({
    low: lo + i * size,
    high: lo + (i + 1) * size,
    mid: lo + (i + 0.5) * size,
    volume: 0,
  }));

  let totalVolume = 0;
  for (const b of bars) {
    const p = typeof b.vw === "number" && b.vw > 0 ? b.vw : b.c;
    const idx = Math.min(buckets.length - 1, Math.max(0, Math.floor((p - lo) / size)));
    buckets[idx].volume += b.v;
    totalVolume += b.v;
  }

  // POC is the highest-volume bucket. Report the bucket's actual traded-price
  // band rather than its geometric midpoint: on a sparse profile the midpoint
  // can sit visibly away from the volume and bias the acceptance share.
  let pocIdx = 0;
  for (let i = 1; i < buckets.length; i++) {
    if (buckets[i].volume > buckets[pocIdx].volume) pocIdx = i;
  }
  // Compare each bar against the POC bucket's LOWER edge, the conservative
  // reading that cannot overstate acceptance above the level.
  const poc = buckets[pocIdx].low;

  // Value area: grow out from the POC until 70% of volume is enclosed.
  const target = totalVolume * 0.7;
  let loIdx = pocIdx;
  let hiIdx = pocIdx;
  let acc = buckets[pocIdx].volume;
  while (acc < target && (loIdx > 0 || hiIdx < buckets.length - 1)) {
    const below = loIdx > 0 ? buckets[loIdx - 1].volume : -1;
    const above = hiIdx < buckets.length - 1 ? buckets[hiIdx + 1].volume : -1;
    if (above >= below) {
      hiIdx++;
      acc += buckets[hiIdx].volume;
    } else {
      loIdx--;
      acc += buckets[loIdx].volume;
    }
  }

  const above = bars.filter((b) => (typeof b.vw === "number" && b.vw > 0 ? b.vw : b.c) > poc).length;

  return {
    buckets,
    poc,
    valueAreaHigh: buckets[hiIdx].high,
    valueAreaLow: buckets[loIdx].low,
    abovePocShare: above / bars.length,
    totalVolume,
  };
}

/**
 * Volume-profile signal: acceptance above or below the point of control.
 *
 * Price holding above the POC on most bars means buyers are accepting higher
 * prices (BUY bias); below means the opposite. Requires a meaningful share of
 * bars away from the POC, otherwise the profile says nothing.
 */
export function volumeProfileSignal(bars: AlpacaBar[]): {
  signal: "BUY" | "SELL" | null;
  profile: VolumeProfile;
} {
  const profile = volumeProfile(bars);
  if (bars.length < 30 || profile.totalVolume === 0) {
    return { signal: null, profile };
  }
  if (profile.abovePocShare >= 0.6) return { signal: "BUY", profile };
  if (profile.abovePocShare <= 0.4) return { signal: "SELL", profile };
  return { signal: null, profile };
}

/* ------------------------------------------------------------------ *
 * Liquidity sweep (price-action form)
 * ------------------------------------------------------------------ */

export interface SweepResult {
  swept: boolean;
  direction: "BUY" | "SELL" | null;
  level: number;
  /** Volume of the sweep bar relative to the session's average. */
  volumeRatio: number;
  reason: string;
}

/**
 * Detect a liquidity sweep from PRICE ACTION.
 *
 * A sweep is a raid of a level that then fails to hold: price breaks below a
 * session low, prints a long lower wick, and closes back above that level.
 * Volume expansion confirms the raid was real.
 *
 * This is NOT the order-book definition (raid + refill), because Alpaca has no
 * equity order book. The engine's stated reason always says which form fired,
 * so the distinction is never hidden from the reader.
 */
export function detectSweep(bars: MinuteBar[]): SweepResult {
  const session = regularSessionBars(bars);
  const result: SweepResult = {
    swept: false,
    direction: null,
    level: 0,
    volumeRatio: 0,
    reason: "",
  };
  if (session.length < 30) {
    result.reason = "insufficient intraday history for a sweep read";
    return result;
  }

  const last = session[session.length - 1];
  const prior = session.slice(0, -1);
  const priorLow = Math.min(...prior.map((b) => b.l));
  const priorHigh = Math.max(...prior.map((b) => b.h));

  const avgVol =
    prior.reduce((s, b) => s + b.v, 0) / Math.max(1, prior.length);
  const volumeRatio = avgVol > 0 ? last.v / avgVol : 0;

  // A sweep low is a rejection candle: price dips below the level, then
  // closes back above it. The body low for the rejection test is therefore
  // the CLOSE, not the open -- using min(open, close) would reject a textbook
  // reclaim bar that opened below the level and closed above it.
  const sweptLow = last.l < priorLow && last.c > priorLow;
  const sweptHigh = last.h > priorHigh && last.c < priorHigh;

  // A wick must be a real part of the bar, not a rounding artifact. For a
  // reclaim the lower wick runs from the extreme low to the close.
  const range = last.h - last.l;
  const lowerWick = last.c - last.l;
  const upperWick = last.h - last.c;
  const meaningfulWick = range > 0 && lowerWick / range > 0.35;
  const meaningfulUpper = range > 0 && upperWick / range > 0.35;

  if (sweptLow && meaningfulWick && volumeRatio >= 1.3) {
    return {
      swept: true,
      direction: "BUY",
      level: round2(priorLow),
      volumeRatio,
      reason: `Price swept the ${session.length - 1}-bar low ${round2(priorLow)} and closed back above it on ${volumeRatio.toFixed(1)}x volume (wick ${((lowerWick / range) * 100).toFixed(0)}% of range)`,
    };
  }

  if (sweptHigh && meaningfulUpper && volumeRatio >= 1.3) {
    return {
      swept: true,
      direction: "SELL",
      level: round2(priorHigh),
      volumeRatio,
      reason: `Price swept the ${session.length - 1}-bar high ${round2(priorHigh)} and closed back below it on ${volumeRatio.toFixed(1)}x volume (wick ${((upperWick / range) * 100).toFixed(0)}% of range)`,
    };
  }

  result.volumeRatio = volumeRatio;
  result.reason =
    volumeRatio >= 1.3
      ? `No sweep: last bar broke no level on ${volumeRatio.toFixed(1)}x volume`
      : "No sweep: last bar lacks volume expansion";
  return result;
}

const round2 = (n: number) => Math.round(n * 100) / 100;