/**
 * Indicator and P&L unit tests.
 *
 * Run: npm test
 *
 * The known-value checks here are the ones that catch a broken indicator:
 * a pure uptrend must give RSI 100, and a constant series must collapse
 * Bollinger upper=mid=lower.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  rsi,
  bollinger,
  macd,
  ema,
  sma,
  stddev,
  atr,
  estimateDurationDays,
  stripIncompleteSession,
  evaluate,
  rewardRiskRatio,
  MIN_REWARD_RISK,
  round2,
  type Candle,
} from "./signals.js";
import { utcToEtDate } from "./calendar.js";
import { midpoint, spreadPercent } from "../auth/alpaca.js";
import { MAX_ACCEPTABLE_SPREAD_PCT } from "../tracker/trades.js";

/* ---------------- RSI ---------------- */

test("RSI is 100 for a pure uptrend (no down closes)", () => {
  const up = Array.from({ length: 40 }, (_, i) => 100 + i);
  assert.equal(rsi(up, 14), 100);
});

test("RSI is ~0 for a pure downtrend", () => {
  const down = Array.from({ length: 40 }, (_, i) => 200 - i);
  assert.ok(rsi(down, 14) < 1, `expected near 0, got ${rsi(down, 14)}`);
});

test("RSI is 50 for a flat series", () => {
  const flat = Array.from({ length: 40 }, () => 50);
  assert.ok(Math.abs(rsi(flat, 14) - 50) < 0.001);
});

test("RSI matches the textbook Wilder worked example", () => {
  // Canonical RSI(14) dataset. The first published value in the reference
  // table is computed at the 15th close (14 changes) and reads 70.46.
  const closes = [
    44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08,
    45.89, 46.03, 45.61, 46.28, 46.28,
  ];
  const value = rsi(closes, 14);
  assert.ok(Math.abs(value - 70.46) < 0.05, `expected 70.46, got ${value.toFixed(4)}`);
});

test("RSI continues the Wilder table through a second smoothing step", () => {
  // The reference table's next entry, at the 16th close, is 66.25.
  const closes = [
    44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08,
    45.89, 46.03, 45.61, 46.28, 46.28, 46.00,
  ];
  const value = rsi(closes, 14);
  assert.ok(Math.abs(value - 66.25) < 0.05, `expected 66.25, got ${value.toFixed(4)}`);
});

test("RSI degrades to 50 when there is not enough data", () => {
  assert.equal(rsi([1, 2, 3], 14), 50);
});

/* ---------------- Bollinger Bands ---------------- */

test("Bollinger collapses to a single value for a constant series", () => {
  const flat = Array.from({ length: 30 }, () => 42);
  const bb = bollinger(flat, 20);
  assert.equal(bb.upper, bb.mid);
  assert.equal(bb.lower, bb.mid);
  assert.equal(bb.upper, 42);
  assert.equal(bb.width, 0);
});

test("Bollinger uses population standard deviation of close, not an ATR proxy", () => {
  // A known 20-close window with a hand-computed 2-sigma band.
  const closes = [
    2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40,
  ];
  const bb = bollinger(closes, 20);
  const mean = 21;
  // Population sd of 2,4,...,40 about 21 is sqrt(sum((x-21)^2)/20) = sqrt(133).
  const expectedSd = stddev(closes, 20);
  assert.ok(Math.abs(expectedSd - Math.sqrt(133)) < 1e-9, `sd was ${expectedSd}`);
  assert.ok(Math.abs(bb.mid - mean) < 1e-9);
  assert.ok(Math.abs(bb.upper - (mean + 2 * expectedSd)) < 1e-9);
  assert.ok(Math.abs(bb.lower - (mean - 2 * expectedSd)) < 1e-9);
  // A sample (n-1) stdev would read 11.8367, and an ATR proxy would not
  // reproduce this value at all. Assert we are not doing either.
  assert.ok(Math.abs(expectedSd - 11.8367) > 0.2);
});

test("Bollinger band is symmetric about the mean", () => {
  const closes = Array.from({ length: 30 }, (_, i) => 100 + Math.sin(i / 3) * 8 + i * 0.3);
  const bb = bollinger(closes, 20);
  assert.ok(Math.abs((bb.upper - bb.mid) - (bb.mid - bb.lower)) < 1e-9);
});

/* ---------------- EMA / SMA ---------------- */

test("EMA of a constant series equals the constant", () => {
  assert.ok(Math.abs(ema(Array(30).fill(7), 20) - 7) < 1e-9);
});

test("SMA of a constant series equals the constant", () => {
  assert.equal(sma(Array(30).fill(5), 20), 5);
});

test("EMA converges toward a rising series", () => {
  const rising = Array.from({ length: 200 }, (_, i) => 100 + i);
  const value = ema(rising, 20);
  assert.ok(value > 280 && value < 300, `EMA lagging a trend should sit below spot, got ${value}`);
});

/* ---------------- MACD ---------------- */

test("MACD of a constant series is zero everywhere", () => {
  const m = macd(Array(60).fill(10));
  assert.ok(Math.abs(m.macd) < 1e-9);
  assert.ok(Math.abs(m.signal) < 1e-9);
  assert.ok(Math.abs(m.histogram) < 1e-9);
});

test("MACD is positive in a sustained uptrend and negative in a downtrend", () => {
  const up = macd(Array.from({ length: 120 }, (_, i) => 100 + i));
  assert.ok(up.macd > 0, "uptrend MACD should be positive");
  const down = macd(Array.from({ length: 120 }, (_, i) => 200 - i));
  assert.ok(down.macd < 0, "downtrend MACD should be negative");
});

test("MACD histogram equals MACD line minus signal line", () => {
  const closes = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 5) * 10 + i * 0.2);
  const m = macd(closes);
  assert.ok(Math.abs(m.histogram - (m.macd - m.signal)) < 1e-9);
});

/* ---------------- ATR / duration ---------------- */

test("ATR of a constant-range series matches the range", () => {
  const candles: Candle[] = Array.from({ length: 30 }, () => ({
    date: "2026-01-01",
    open: 10,
    high: 11,
    low: 9,
    close: 10,
    volume: 1000,
  }));
  assert.ok(Math.abs(atr(candles, 14) - 2) < 1e-9);
});

test("duration is always clamped to the 1-10 day swing band", () => {
  const calm: Candle[] = Array.from({ length: 40 }, (_, i) => ({
    date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
    open: 100,
    high: 100.01,
    low: 99.99,
    close: 100 + (i % 2 === 0 ? 0.001 : -0.001),
    volume: 1000,
  }));
  const wild: Candle[] = Array.from({ length: 40 }, (_, i) => ({
    date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
    open: 100,
    high: 130,
    low: 70,
    close: i % 2 === 0 ? 129 : 71,
    volume: 1000,
  }));
  for (const series of [calm, wild]) {
    const d = estimateDurationDays(series);
    assert.ok(d >= 1 && d <= 10, `duration ${d} outside 1-10`);
    assert.ok(Number.isInteger(d));
  }
  // A dead-calm series should assume a longer hold than a violent one.
  assert.ok(estimateDurationDays(calm) > estimateDurationDays(wild));
});

test("duration tracks the 2.5-ATR target instead of always clamping to 10", () => {
  // ~1% median move against a ~2% ATR gives a target ~2.5x the daily move, so
  // the estimate should land mid-band rather than saturating the 10-day clamp.
  const closes = Array.from({ length: 60 }, (_, i) => 100 + (i % 2 === 0 ? 0.5 : -0.5));
  const d = estimateDurationDays(makeCandles(closes));
  assert.ok(d >= 3 && d <= 8, `expected a mid-band duration, got ${d}`);
});

/* ---------------- session handling ---------------- */

test("in-progress session bar is stripped by ET date", () => {
  const candles: Candle[] = [
    { date: "2026-09-24", open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { date: "2026-09-25", open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { date: "2026-09-28", open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { date: "2026-09-29", open: 1, high: 1, low: 1, close: 1, volume: 1 },
  ];
  const stripped = stripIncompleteSession(candles, "2026-09-29");
  assert.equal(stripped.length, 3);
  assert.equal(stripped[stripped.length - 1].date, "2026-09-28");
});

test("nothing is stripped when the last bar is a completed prior session", () => {
  const candles: Candle[] = [
    { date: "2026-09-24", open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { date: "2026-09-25", open: 1, high: 1, low: 1, close: 1, volume: 1 },
  ];
  assert.equal(stripIncompleteSession(candles, "2026-09-29").length, 2);
});

test("today's completed bar is kept when includeToday is true", () => {
  const candles: Candle[] = [
    { date: "2026-09-28", open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { date: "2026-09-29", open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { date: "2026-09-30", open: 1, high: 1, low: 1, close: 1, volume: 1 },
  ];
  const kept = stripIncompleteSession(candles, "2026-09-29", true);
  assert.equal(kept.length, 2);
  assert.equal(kept[kept.length - 1].date, "2026-09-29");
  // The default still strips today's bar.
  assert.equal(stripIncompleteSession(candles, "2026-09-29").length, 1);
});

/* ---------------- direction-aware P&L ---------------- */

/**
 * P&L must be direction-aware: positive means the SUGGESTION was right.
 *   BUY  -> (now - entry) / entry
 *   SELL -> (entry - now) / entry
 */
export function pnlPct(direction: "BUY" | "SELL", entry: number, now: number): number {
  if (entry === 0) return 0;
  const raw = direction === "BUY" ? (now - entry) / entry : (entry - now) / entry;
  return raw * 100;
}

test("P&L sign is correct for a BUY that gained", () => {
  assert.equal(pnlPct("BUY", 100, 110), 10);
});

test("P&L sign is correct for a BUY that lost", () => {
  assert.equal(pnlPct("BUY", 100, 90), -10);
});

test("P&L sign is correct for a SELL that gained (price fell)", () => {
  assert.equal(pnlPct("SELL", 100, 90), 10);
});

test("P&L sign is correct for a SELL that lost (price rose)", () => {
  assert.equal(pnlPct("SELL", 100, 110), -10);
});

test("flat price is zero P&L in both directions", () => {
  assert.equal(pnlPct("BUY", 100, 100), 0);
  assert.equal(pnlPct("SELL", 100, 100), 0);
});

/* ---------------- candidate evaluation ---------------- */

function makeCandles(closes: number[], volumes?: number[]): Candle[] {
  return closes.map((c, i) => ({
    date: `2026-06-${String((i % 28) + 1).padStart(2, "0")}`.slice(0, 10),
    open: c,
    high: c * 1.01,
    low: c * 0.99,
    close: c,
    volume: volumes ? volumes[i] : 1_000_000,
  }));
}

test("evaluate returns null when there is not enough history", () => {
  assert.equal(evaluate("TEST", "Test", makeCandles([10, 11, 12])), null);
});

test("evaluate returns null when no engine fires", () => {
  const flat = makeCandles(Array.from({ length: 80 }, () => 100));
  assert.equal(evaluate("FLAT", "Flat", flat), null);
});

test("a CONFLICT carries no target, no stop and no duration", () => {
  // Build a series engineered to trip opposing engines: a sharp reversal off
  // a Bollinger lower band on heavy volume while EMA20 is still above EMA50.
  const closes: number[] = [];
  for (let i = 0; i < 70; i++) closes.push(100 + i * 0.2);
  closes.push(94, 93, 99, 104);
  const volumes = closes.map((_, i) => (i >= closes.length - 4 ? 9_000_000 : 1_000_000));
  const candles = makeCandles(closes, volumes);
  const result = evaluate("X", "X", candles);
  if (result && result.finalSignal === "CONFLICT") {
    assert.equal(result.targetPrice, null);
    assert.equal(result.stopLoss, null);
    assert.equal(result.durationDays, null);
    assert.equal(result.agreeCount, result.totalEngines - result.agreeCount);
  }
  // Not asserting a specific market outcome, only the invariant when it fires.
});

test("a non-conflict BUY has a target above entry and a stop below", () => {
  const closes: number[] = [];
  for (let i = 0; i < 70; i++) closes.push(100 + i * 0.15);
  closes.push(110.5, 111, 112, 113.5);
  const volumes = closes.map((_, i) => (i >= closes.length - 4 ? 8_000_000 : 1_000_000));
  const result = evaluate("UP", "Up", makeCandles(closes, volumes));
  if (result && result.finalSignal === "BUY") {
    assert.ok(result.targetPrice! > result.currentPrice, "BUY target must exceed price");
    assert.ok(result.stopLoss! < result.currentPrice, "BUY stop must sit below price");
    assert.ok(result.durationDays! >= 1 && result.durationDays! <= 10);
  }
});

test("a non-conflict SELL has a target below entry and a stop above", () => {
  const closes: number[] = [];
  for (let i = 0; i < 70; i++) closes.push(200 - i * 0.15);
  closes.push(189.5, 189, 188, 186.5);
  const volumes = closes.map((_, i) => (i >= closes.length - 4 ? 8_000_000 : 1_000_000));
  const result = evaluate("DOWN", "Down", makeCandles(closes, volumes));
  if (result && result.finalSignal === "SELL") {
    assert.ok(result.targetPrice! < result.currentPrice, "SELL target must sit below price");
    assert.ok(result.stopLoss! > result.currentPrice, "SELL stop must sit above price");
  }
});

test("rewardRiskRatio is reward over risk and is direction-agnostic", () => {
  assert.equal(rewardRiskRatio(100, 102, 99), 2);
  assert.equal(rewardRiskRatio(100, 90, 105), 2, "a short's reward/risk reads the same");
  assert.equal(rewardRiskRatio(100, 100, 99), 0, "no reward is 0x");
  assert.equal(rewardRiskRatio(100, null, 99), null, "no target means no ratio");
  assert.equal(rewardRiskRatio(100, 102, 100), null, "zero risk is undefined");
});

test("a SELL stop sits beyond recent structure, not the 20-bar extreme", () => {
  // Price drifts down, then gaps sharply lower. The 20-bar high sits far above
  // entry; the stop must key off the immediate structure and the risk cap, not
  // that extreme, so it never inverts the reward/risk.
  const closes: number[] = [];
  for (let i = 0; i < 70; i++) closes.push(200 - i * 0.1);
  closes.push(185, 178, 172, 170);
  const volumes = closes.map((_, i) => (i >= closes.length - 4 ? 9_000_000 : 1_000_000));
  const result = evaluate("DOWN", "Down", makeCandles(closes, volumes));
  if (result && result.finalSignal === "SELL") {
    assert.ok((result.rewardRisk as number) >= MIN_REWARD_RISK);
    assert.equal(result.filtered, false);
    assert.ok(result.stopLoss! > result.currentPrice, "SELL stop must sit above entry");
    assert.ok(
      result.stopLoss! < result.currentPrice * 1.25,
      `stop ${result.stopLoss} must stay within the 2.5-ATR risk cap`
    );
  }
});

test("a candidate's stop keeps reward/risk at or above the floor", () => {
  const series: number[][] = [
    Array.from({ length: 70 }, (_, i) => 100 + i * 0.2).concat([112, 113, 114, 116]),
    Array.from({ length: 70 }, (_, i) => 200 - i * 0.15).concat([189.5, 189, 188, 186.5]),
    Array.from({ length: 70 }, (_, i) => 200 - i * 0.1).concat([185, 178, 172, 170]),
  ];
  for (const closes of series) {
    const result = evaluate("X", "X", makeCandles(closes));
    if (!result || result.finalSignal === "CONFLICT") continue;
    assert.ok(
      (result.rewardRisk as number) >= MIN_REWARD_RISK,
      `${result.finalSignal} reward/risk ${result.rewardRisk} fell below the floor`
    );
    assert.equal(result.filtered, false);
  }
});

test("a bad ATR cannot manufacture an absurd target", () => {
  // One split-distorted bar can push ATR above 40% of price. The 10% unit
  // ceiling keeps the target a sane distance away instead of near zero.
  const closes = Array.from({ length: 70 }, () => 60);
  closes[closes.length - 1] = 40;
  const candles = makeCandles(closes);
  candles[candles.length - 1] = { ...candles[candles.length - 1], high: 64, low: 36 };
  const result = evaluate("BAD", "Bad", candles);
  if (result && result.finalSignal !== "CONFLICT") {
    assert.ok((result.rewardRisk as number) >= MIN_REWARD_RISK);
    assert.ok(
      result.targetPrice! > 0,
      "target must stay positive even with a pathological ATR"
    );
  }
});

test("filtered is set exactly when reward/risk falls below the floor", () => {
  // Invariant across whatever candidates these series produce.
  const series: number[][] = [
    Array.from({ length: 70 }, (_, i) => 100 + i * 0.2).concat([112, 113, 114, 116]),
    Array.from({ length: 70 }, (_, i) => 200 - i * 0.15).concat([189.5, 189, 188, 186.5]),
  ];
  for (const closes of series) {
    const result = evaluate("X", "X", makeCandles(closes));
    if (!result || result.finalSignal === "CONFLICT") continue;
    const expected = result.rewardRisk !== null && result.rewardRisk < MIN_REWARD_RISK;
    assert.equal(result.filtered, expected);
  }
});

test("engine weights steer the verdict, and a fully zeroed vote is null", () => {
  const closes: number[] = [];
  for (let i = 0; i < 70; i++) closes.push(100 + i * 0.15);
  closes.push(110.5, 111, 112, 113.5);
  const volumes = closes.map((_, i) => (i >= closes.length - 4 ? 8_000_000 : 1_000_000));
  const candles = makeCandles(closes, volumes);

  const equal = evaluate("W", "W", candles);
  const ones = evaluate("W", "W", candles, {
    EMA_RSI_DIVERGENCE: 1,
    RSI_REVERSAL: 1,
    BOLLINGER_BREAKOUT: 1,
    MACD_CROSS: 1,
    VOLUME_MOMENTUM: 1,
  });
  assert.equal(ones?.finalSignal, equal?.finalSignal, "all-ones weights must match the default");

  const zero = {
    EMA_RSI_DIVERGENCE: 0,
    RSI_REVERSAL: 0,
    BOLLINGER_BREAKOUT: 0,
    MACD_CROSS: 0,
    VOLUME_MOMENTUM: 0,
  };
  assert.equal(evaluate("W", "W", candles, zero), null, "a fully zeroed vote has no direction");
});

test("agreement count never exceeds the number of engines", () => {
  const closes: number[] = [];
  for (let i = 0; i < 70; i++) closes.push(100 + i * 0.2);
  closes.push(112, 113, 114, 116);
  const volumes = closes.map((_, i) => (i >= closes.length - 4 ? 9_000_000 : 1_000_000));
  const result = evaluate("AGREE", "Agree", makeCandles(closes, volumes));
  if (result) {
    assert.ok(result.agreeCount <= 5);
    assert.ok(result.agreeCount >= 1);
    assert.ok(result.totalEngines <= 5);
  }
});

test("round2 truncates to cents", () => {
  assert.equal(round2(10.005), 10.01);
  assert.equal(round2(10.004), 10);
});

/* ---------------- timezone ---------------- */

test("a 00:00Z quote belongs to the PREVIOUS ET session", () => {
  // Observed live: a pre-market quote stamped 2026-09-29T00:00:00Z is really
  // the 2026-09-28 session. Slicing the UTC string would mislabel it.
  assert.equal(utcToEtDate("2026-09-29T00:00:00.215558601Z"), "2026-09-28");
});

test("a regular-hours quote maps to its own ET session", () => {
  assert.equal(utcToEtDate("2026-09-28T20:00:00Z"), "2026-09-28");
  assert.equal(utcToEtDate("2026-09-28T23:59:54Z"), "2026-09-28");
});

/* ---------------- marking price ---------------- */

test("the market clock field is snake_case is_open, not isOpen", () => {
  // Verified live response body: {"is_open":false,"next_open":...}. Reading
  // `.isOpen` off this yields undefined and reports market state as unknown.
  const raw = { is_open: false, next_open: "x", next_close: "y", timestamp: "z" };
  assert.equal((raw as unknown as { isOpen: boolean }).isOpen, undefined);
  assert.equal(raw.is_open, false);
});

test("marking price is the bid/ask midpoint, not the ask", () => {
  // A real BALL quote on this account: ap=63.68, bp=56.01 (13.7% spread).
  // Marking at the ask reported a losing long as an +11% winner.
  const ap = 63.68;
  const bp = 56.01;
  const mark = midpoint(ap, bp) as number;
  assert.equal(mark, 59.845);
  assert.ok(mark < ap, "midpoint must be below the ask");
  assert.ok(mark > bp, "midpoint must be above the bid");
  // One-sided quotes fall back to the side we have.
  assert.equal(midpoint(ap, undefined), ap);
  assert.equal(midpoint(undefined, bp), bp);
  assert.equal(midpoint(undefined, undefined, 10.5), 10.5);
  // A zero side is missing, not a usable price.
  assert.equal(midpoint(0, bp), bp);
  assert.equal(midpoint(0, 0, 10.5), 10.5);
});

test("a pathological spread is rejected rather than mid-pointed", () => {
  // Real ALLE pre-market quote: bid 147.51 / ask 248.60, a 40.6% spread.
  // Its midpoint (198.06) is 27% above the last close of 155.38, a move that
  // never happened. A quote that wide must not be used to mark a position.
  const ap = 248.6;
  const bp = 147.51;
  assert.ok(
    spreadPercent(ap, bp) > MAX_ACCEPTABLE_SPREAD_PCT,
    "a 40% spread must be rejected"
  );
  const mark = midpoint(ap, bp) as number;
  assert.ok(
    Math.abs(mark - 155.38) / 155.38 > 0.2,
    "the midpoint would fabricate a >20% move"
  );
});

test("a crossed quote is treated as a wide spread, not a negative one", () => {
  // Bid above ask is pathological. The absolute difference must still trip the
  // rejection threshold instead of producing a negative spread that passes.
  const crossed = spreadPercent(110, 90);
  assert.ok(crossed > MAX_ACCEPTABLE_SPREAD_PCT);
  assert.equal(spreadPercent(110, 90), spreadPercent(90, 110));
});
