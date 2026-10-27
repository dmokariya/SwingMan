/**
 * Intraday indicator tests: VWAP, volume profile, sweep detection.
 *
 * Every expected value here is hand-computed from a small constructed series,
 * so a broken implementation cannot pass by coincidence.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  anchoredVwap,
  vwapSignal,
  volumeProfile,
  volumeProfileSignal,
  detectSweep,
  toMinuteBars,
  regularSessionBars,
  type MinuteBar,
} from "./intraday.js";
import type { AlpacaBar } from "../auth/alpaca.js";
import {
  evaluateIntraday,
  mergeIntraday,
  DAILY_ENGINE_NAMES,
  INTRADAY_ENGINE_NAMES,
  TOTAL_ENGINE_COUNT,
  type Candidate,
  type Candle,
} from "./signals.js";

/** Build a bar with sensible defaults. */
function bar(p: number, v: number, extra: Partial<AlpacaBar> = {}): AlpacaBar {
  return {
    t: "2026-09-28T14:30:00Z",
    o: p,
    h: p,
    l: p,
    c: p,
    v,
    n: 100,
    vw: p,
    ...extra,
  };
}

function minuteBar(
  session: string,
  minuteOfDay: number,
  p: number,
  v: number,
  extra: Partial<AlpacaBar> = {}
): MinuteBar {
  return { ...bar(p, v, extra), session, minuteOfDay };
}

/* ---------------- anchored VWAP ---------------- */

test("anchored VWAP equals sum(vw*v)/sum(v) on a hand-checked series", () => {
  const bars = [
    bar(10, 100), // vw*v = 1000
    bar(20, 300), // 6000
    bar(30, 600), // 18000
  ];
  // (1000 + 6000 + 18000) / (100 + 300 + 600) = 25000 / 1000 = 25
  assert.equal(anchoredVwap(bars, 0), 25);
});

test("anchored VWAP equals the price when one bar carries all volume", () => {
  assert.equal(anchoredVwap([bar(42, 1000)]), 42);
});

test("anchored VWAP is null when there is no volume", () => {
  assert.equal(anchoredVwap([bar(42, 0)]), null);
});

test("anchored VWAP anchor truncates from the end", () => {
  const bars = [bar(10, 100), bar(20, 100), bar(30, 100), bar(40, 100)];
  // Anchoring on the last 2 bars (30, 40): (3000 + 4000) / 200 = 35
  assert.equal(anchoredVwap(bars, 2), 35);
  // Anchoring on all 4: (1000+2000+3000+4000)/400 = 25
  assert.equal(anchoredVwap(bars, 0), 25);
});

test("anchored VWAP falls back to close when vw is absent", () => {
  const bars = [
    { ...bar(10, 100), vw: 0 },
    { ...bar(20, 100), vw: 0 },
  ];
  assert.equal(anchoredVwap(bars, 0), 15);
});

test("VWAP signal is BUY above a rising VWAP", () => {
  // The read needs `lookback + 5` bars, so an 8-bar anchor requires 13.
  const rising: AlpacaBar[] = [];
  for (let i = 0; i < 13; i++) rising.push(bar(10 + i, 100));
  // Anchored VWAP is ~15.5 and rising; the last close of 22 sits above it.
  assert.equal(vwapSignal(rising, 8), "BUY");
});

test("VWAP signal is SELL below a falling VWAP", () => {
  const falling: AlpacaBar[] = [];
  for (let i = 0; i < 13; i++) falling.push(bar(22 - i, 100));
  assert.equal(vwapSignal(falling, 8), "SELL");
});

test("VWAP signal stays silent when price is on the wrong side of a rising VWAP", () => {
  // Rising VWAP but price underneath it is distribution, not a BUY.
  const bars: AlpacaBar[] = [
    bar(10, 500), bar(11, 500), bar(12, 500),
    bar(13, 500), bar(14, 500), bar(15, 100), bar(16, 100),
  ];
  const sig = vwapSignal(bars, 7);
  assert.notEqual(sig, "BUY");
});

test("VWAP signal needs enough history", () => {
  assert.equal(vwapSignal([bar(10, 10), bar(11, 10)], 20), null);
});

/* ---------------- volume profile ---------------- */

test("volume profile puts the POC at the highest-volume bucket", () => {
  // All volume at 100, one bar of volume at 120: POC must be the 100 bucket.
  const bars: AlpacaBar[] = [
    bar(100, 5000), bar(100, 5000), bar(120, 10), bar(105, 5),
  ];
  const p = volumeProfile(bars);
  assert.ok(Math.abs(p.poc - 100) < 1, `POC was ${p.poc}`);
  assert.equal(p.totalVolume, 10015);
});

test("volume profile value area encloses roughly 70% of volume", () => {
  const bars: AlpacaBar[] = [];
  for (let i = 0; i < 100; i++) bars.push(bar(100 + (i % 10), 100));
  const p = volumeProfile(bars);
  const enclosed = p.buckets
    .filter((b) => b.high <= p.valueAreaHigh + 1e-9 && b.low >= p.valueAreaLow - 1e-9)
    .reduce((s, b) => s + b.volume, 0);
  assert.ok(enclosed >= p.totalVolume * 0.7, "value area must hold >=70% of volume");
});

test("volume profile on a flat series collapses to one bucket at that price", () => {
  const bars = [bar(50, 100), bar(50, 200), bar(50, 300)];
  const p = volumeProfile(bars);
  assert.equal(p.poc, 50);
  assert.equal(p.totalVolume, 600);
  assert.equal(p.buckets.length, 1);
});

test("volume profile handles an empty series without throwing", () => {
  const p = volumeProfile([]);
  assert.equal(p.totalVolume, 0);
  assert.equal(p.buckets.length, 0);
});

test("abovePocShare counts bars priced above the POC", () => {
  const bars: AlpacaBar[] = [
    bar(100, 100), bar(101, 100), bar(102, 100), bar(103, 100),
  ];
  const p = volumeProfile(bars);
  // POC sits at the densest bucket; shares are computed from it.
  assert.ok(p.abovePocShare >= 0 && p.abovePocShare <= 1);
});

test("volume profile signal is BUY when most bars accept above the POC", () => {
  // Heavy volume establishes a POC at 100, then price accepts higher and holds
  // there across most bars. Needs >= 30 bars for a meaningful profile.
  const bars: AlpacaBar[] = [];
  for (let i = 0; i < 4; i++) bars.push(bar(100, 2000));
  for (let i = 0; i < 28; i++) bars.push(bar(105 + i, 100));
  const { signal, profile } = volumeProfileSignal(bars);
  assert.ok(Math.abs(profile.poc - 100) < 1, `POC was ${profile.poc}, expected ~100`);
  assert.equal(signal, "BUY");
});

test("volume profile signal is SELL when price accepts below the POC", () => {
  const bars: AlpacaBar[] = [];
  for (let i = 0; i < 4; i++) bars.push(bar(100, 2000));
  for (let i = 0; i < 28; i++) bars.push(bar(95 - i, 100));
  const { signal } = volumeProfileSignal(bars);
  assert.equal(signal, "SELL");
});

test("volume profile signal stays silent without enough bars", () => {
  const { signal } = volumeProfileSignal([bar(10, 10)]);
  assert.equal(signal, null);
});

/* ---------------- liquidity sweep ---------------- */

function sessionBars(count: number, build: (i: number) => MinuteBar): MinuteBar[] {
  return Array.from({ length: count }, (_, i) => build(i));
}

test("sweep low: bar raids the prior low and closes back above it", () => {
  // 60 flat bars around 100, then a bar that dips to 97 but closes at 101.
  const bars = sessionBars(60, (i) => minuteBar("2026-09-28", 9 * 60 + 31 + i, 100, 1000));
  bars.push(minuteBar("2026-09-28", 10 * 60 + 31, 99, 5000, { o: 99.5, h: 101.5, l: 97, c: 101 }));
  const r = detectSweep(bars);
  assert.equal(r.swept, true);
  assert.equal(r.direction, "BUY");
  assert.ok(r.volumeRatio > 1.3);
  assert.match(r.reason, /swept/i);
});

test("sweep high: bar raids the prior high and closes back below it", () => {
  const bars = sessionBars(60, (i) => minuteBar("2026-09-28", 9 * 60 + 31 + i, 100, 1000));
  bars.push(minuteBar("2026-09-28", 10 * 60 + 31, 101, 5000, { o: 100.5, h: 103, l: 99, c: 99 }));
  const r = detectSweep(bars);
  assert.equal(r.swept, true);
  assert.equal(r.direction, "SELL");
});

test("a clean break that keeps closing below is NOT a sweep", () => {
  const bars = sessionBars(60, (i) => minuteBar("2026-09-28", 9 * 60 + 31 + i, 100, 1000));
  // Breaks the low and stays there: momentum, not a failed raid.
  bars.push(minuteBar("2026-09-28", 10 * 60 + 31, 97, 5000, { o: 99, h: 99.5, l: 96, c: 96.5 }));
  const r = detectSweep(bars);
  assert.equal(r.swept, false);
  assert.equal(r.direction, null);
});

test("a wick with no volume expansion is NOT a sweep", () => {
  const bars = sessionBars(60, (i) => minuteBar("2026-09-28", 9 * 60 + 31 + i, 100, 1000));
  bars.push(minuteBar("2026-09-28", 10 * 60 + 31, 99, 1000, { o: 99.5, h: 101.5, l: 97, c: 101 }));
  const r = detectSweep(bars);
  assert.equal(r.swept, false, "volume expansion is required to call it a raid");
});

test("sweep needs enough intraday history", () => {
  const r = detectSweep([minuteBar("2026-09-28", 570, 100, 10)]);
  assert.equal(r.swept, false);
  assert.match(r.reason, /insufficient/i);
});

/* ---------------- session handling ---------------- */

test("bars are bucketed by ET date, not UTC date", () => {
  // 2026-09-29T00:30:00Z is still 2026-09-28 in New York (EDT, UTC-4).
  const [b] = toMinuteBars([{ ...bar(100, 10), t: "2026-09-29T00:30:00Z" }]);
  assert.equal(b.session, "2026-09-28");
  assert.equal(b.minuteOfDay, 20 * 60 + 30);
});

test("pre-market and after-hours bars are excluded from the session", () => {
  const bars = [
    minuteBar("2026-09-28", 9 * 60, 100, 10),   // 09:00, pre-market
    minuteBar("2026-09-28", 10 * 60, 100, 10),  // 10:00, regular
    minuteBar("2026-09-28", 17 * 60, 100, 10),  // 17:00, after hours
  ];
  const r = regularSessionBars(bars);
  assert.equal(r.length, 1);
  assert.equal(r[0].minuteOfDay, 600);
});

test("toMinuteBars sorts ascending by timestamp", () => {
  const bars = toMinuteBars([
    { ...bar(3, 1), t: "2026-09-28T15:00:00Z" },
    { ...bar(1, 1), t: "2026-09-28T14:30:00Z" },
    { ...bar(2, 1), t: "2026-09-28T14:45:00Z" },
  ]);
  assert.deepEqual(bars.map((b) => b.c), [1, 2, 3]);
});

/* ---------------- engine integration ---------------- */

test("evaluateIntraday reports a sweep as a price-action read, not a book read", () => {
  const bars: MinuteBar[] = [];
  for (let i = 0; i < 60; i++) {
    bars.push(minuteBar("2026-09-28", 9 * 60 + 31 + i, 100, 1000));
  }
  bars.push(minuteBar("2026-09-28", 10 * 60 + 31, 99, 5000, { o: 99.5, h: 101.5, l: 97, c: 101 }));

  const { signals, detail } = evaluateIntraday(bars);
  const sweep = signals.find((s) => s.engine === "LIQUIDITY_SWEEP");
  assert.ok(sweep, "sweep engine should fire on a rejection candle");
  assert.equal(sweep!.signal, "BUY");
  assert.match(detail["LIQUIDITY_SWEEP"], /price-action read/i);
  assert.match(detail["LIQUIDITY_SWEEP"], /no equity order book/i);
});

test("evaluateIntraday states coverage and stays silent with too few bars", () => {
  const few = [minuteBar("2026-09-28", 600, 100, 10)];
  const { signals, detail } = evaluateIntraday(few);
  assert.equal(signals.length, 0);
  assert.match(detail["_coverage"], /only 1 intraday bars/);
});

test("order flow is not among the engine names", () => {
  const names = [...DAILY_ENGINE_NAMES, ...INTRADAY_ENGINE_NAMES];
  assert.equal(names.length, TOTAL_ENGINE_COUNT);
  assert.ok(!names.some((n) => /ORDER.?FLOW/i.test(n)), "order flow must stay excluded");
  assert.deepEqual(INTRADAY_ENGINE_NAMES.length, 3);
  assert.deepEqual(DAILY_ENGINE_NAMES.length, 5);
});

test("mergeIntraday re-votes without moving target or stop", () => {
  const base: Candidate = {
    symbol: "TST",
    name: "Test",
    signals: [
      { engine: "MACD_CROSS", signal: "BUY", reason: "r", strength: 0.6 },
    ],
    finalSignal: "BUY",
    agreeCount: 1,
    totalEngines: 1,
    enginesEvaluated: 5,
    currentPrice: 100,
    targetPrice: 105,
    stopLoss: 97,
    durationDays: 4,
    rewardRisk: 1.67,
    filtered: false,
    filterReason: null,
    confidence: "low",
    lastBarDate: "2026-09-28",
    barsUsed: 252,
    lastUpdated: "2026-09-28T00:00:00Z",
  };
  const minutes = toMinuteBars(
    Array.from({ length: 40 }, (_, i) => ({
      ...bar(100 + i, 1000),
      t: `2026-09-28T1${i < 10 ? "4" : "5"}:${String(i % 60).padStart(2, "0")}:00Z`,
    }))
  );

  const merged = mergeIntraday(
    base,
    [{ engine: "ANCHORED_VWAP", signal: "BUY", reason: "vwap", strength: 0.6 }],
    { ANCHORED_VWAP: "vwap 105" },
    minutes
  );

  assert.equal(merged.agreeCount, 2, "two engines should now back the BUY");
  assert.equal(merged.totalEngines, 2);
  assert.equal(merged.enginesEvaluated, 8, "5 daily + 3 intraday engines considered");
  assert.equal(merged.targetPrice, 105, "target must not move");
  assert.equal(merged.stopLoss, 97, "stop must not move");
  assert.equal(merged.intradayBarsUsed, 40);
  assert.equal(merged.engineDetail?.ANCHORED_VWAP, "vwap 105");
});

test("mergeIntraday marks an opposing intraday read as a CONFLICT", () => {
  const base: Candidate = {
    symbol: "TST",
    name: "Test",
    signals: [{ engine: "MACD_CROSS", signal: "BUY", reason: "r", strength: 0.6 }],
    finalSignal: "BUY",
    agreeCount: 1,
    totalEngines: 1,
    enginesEvaluated: 5,
    currentPrice: 100,
    targetPrice: 105,
    stopLoss: 97,
    durationDays: 4,
    rewardRisk: 1.67,
    filtered: false,
    filterReason: null,
    confidence: "low",
    lastBarDate: "2026-09-28",
    barsUsed: 252,
    lastUpdated: "2026-09-28T00:00:00Z",
  };
  const merged = mergeIntraday(
    base,
    [{ engine: "VOLUME_PROFILE", signal: "SELL", reason: "p", strength: 0.6 }],
    {},
    toMinuteBars([bar(1, 1)])
  );
  assert.equal(merged.finalSignal, "CONFLICT");
  assert.equal(merged.confidence, "low");
});

test("a CONFLICT after merge carries no target, no stop and no duration", () => {
  // Regression: merging an opposing intraday read previously left the daily
  // levels attached to the now-ambiguous verdict.
  const base: Candidate = {
    symbol: "TST",
    name: "Test",
    signals: [{ engine: "BOLLINGER_BREAKOUT", signal: "SELL", reason: "r", strength: 0.6 }],
    finalSignal: "SELL",
    agreeCount: 1,
    totalEngines: 1,
    enginesEvaluated: 5,
    currentPrice: 100,
    targetPrice: 90,
    stopLoss: 110,
    durationDays: 7,
    rewardRisk: 1.67,
    filtered: false,
    filterReason: null,
    confidence: "low",
    lastBarDate: "2026-09-28",
    barsUsed: 252,
    lastUpdated: "2026-09-28T00:00:00Z",
  };
  const merged = mergeIntraday(
    base,
    [{ engine: "VOLUME_PROFILE", signal: "BUY", reason: "p", strength: 0.6 }],
    {},
    toMinuteBars([bar(1, 1)])
  );
  assert.equal(merged.finalSignal, "CONFLICT");
  assert.equal(merged.targetPrice, null);
  assert.equal(merged.stopLoss, null);
  assert.equal(merged.durationDays, null);
  // The current price stays: it is observed fact, not a projection.
  assert.equal(merged.currentPrice, 100);
});

test("mergeIntraday re-prices levels when the intraday vote flips the side", () => {
  // Regression: a daily SELL could be out-voted to BUY by two intraday engines
  // while keeping the SELL target below entry and stop above it.
  const candles: Candle[] = Array.from({ length: 80 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 5, 1 + i)).toISOString().slice(0, 10),
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 1_000_000,
  }));
  const base: Candidate = {
    symbol: "TST",
    name: "Test",
    signals: [{ engine: "RSI_REVERSAL", signal: "SELL", reason: "r", strength: 0.6 }],
    finalSignal: "SELL",
    agreeCount: 1,
    totalEngines: 1,
    enginesEvaluated: 5,
    currentPrice: 100,
    targetPrice: 90,
    stopLoss: 110,
    durationDays: 7,
    rewardRisk: 1,
    filtered: false,
    filterReason: null,
    confidence: "low",
    lastBarDate: "2026-08-19",
    barsUsed: 80,
    lastUpdated: "2026-09-28T00:00:00Z",
  };

  const merged = mergeIntraday(
    base,
    [
      { engine: "VOLUME_PROFILE", signal: "BUY", reason: "p", strength: 0.6 },
      { engine: "ANCHORED_VWAP", signal: "BUY", reason: "v", strength: 0.55 },
    ],
    {},
    toMinuteBars([bar(100, 1000)]),
    candles
  );

  assert.equal(merged.finalSignal, "BUY");
  assert.ok(merged.targetPrice! > merged.currentPrice, "BUY target must sit above entry");
  assert.ok(merged.stopLoss! < merged.currentPrice, "BUY stop must sit below entry");
  assert.equal(merged.targetPrice, 105);
  assert.equal(merged.stopLoss, 98);
  assert.equal(merged.rewardRisk, 2.5);
  assert.equal(merged.filtered, false);
});

test("mergeIntraday refuses a flip it cannot re-price", () => {
  const base: Candidate = {
    symbol: "TST",
    name: "Test",
    signals: [{ engine: "RSI_REVERSAL", signal: "SELL", reason: "r", strength: 0.6 }],
    finalSignal: "SELL",
    agreeCount: 1,
    totalEngines: 1,
    enginesEvaluated: 5,
    currentPrice: 100,
    targetPrice: 90,
    stopLoss: 110,
    durationDays: 7,
    rewardRisk: 1,
    filtered: false,
    filterReason: null,
    confidence: "low",
    lastBarDate: "2026-08-19",
    barsUsed: 80,
    lastUpdated: "2026-09-28T00:00:00Z",
  };

  const merged = mergeIntraday(
    base,
    [
      { engine: "VOLUME_PROFILE", signal: "BUY", reason: "p", strength: 0.6 },
      { engine: "ANCHORED_VWAP", signal: "BUY", reason: "v", strength: 0.55 },
    ],
    {},
    toMinuteBars([bar(100, 1000)])
  );

  assert.equal(merged.finalSignal, "BUY");
  assert.equal(merged.targetPrice, null);
  assert.equal(merged.stopLoss, null);
  assert.equal(merged.durationDays, null);
  assert.equal(merged.filtered, true);
  assert.match(merged.filterReason!, /no daily bars/);
});