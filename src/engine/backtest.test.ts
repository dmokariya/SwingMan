/**
 * Backtest simulation, metrics, portfolio and attribution tests.
 *
 * The exit/cost arithmetic is pinned with hand-built candidates so the test does
 * not depend on whether `evaluate` happens to fire on synthetic bars. The
 * evaluator's own behaviour is covered in signals.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Candle, Candidate } from "./signals.js";
import {
  simulateTrade,
  runBacktest,
  summarizeTrades,
  simulatePortfolio,
  attribute,
  byEngine,
  byDirection,
  excursionStats,
  walkForward,
  DEFAULT_BACKTEST_CONFIG,
  type BacktestTrade,
} from "./backtest.js";

/** Four-price bars with sequential dates. */
function bars(rows: Array<[number, number, number, number]>): Candle[] {
  return rows.map(([o, h, l, c], i) => ({
    date: `2026-01-${String(i + 1).padStart(2, "0")}`,
    open: o,
    high: h,
    low: l,
    close: c,
    volume: 1_000,
  }));
}

function candidate(partial: Partial<Candidate>): Candidate {
  return {
    symbol: "TST",
    name: "Test",
    signals: [],
    finalSignal: "BUY",
    agreeCount: 1,
    totalEngines: 1,
    enginesEvaluated: 5,
    currentPrice: 100,
    targetPrice: 105,
    stopLoss: 97,
    durationDays: 4,
    rewardRisk: 2,
    filtered: false,
    filterReason: null,
    confidence: "low",
    lastBarDate: "2026-01-02",
    barsUsed: 100,
    lastUpdated: "2026-01-02T00:00:00Z",
    ...partial,
  } as Candidate;
}

const cfg = (over: Partial<typeof DEFAULT_BACKTEST_CONFIG> = {}) => ({
  ...DEFAULT_BACKTEST_CONFIG,
  ...over,
});

/* ---------------- simulation ---------------- */

test("entry is the next session's open, never the signal close", () => {
  const c = bars([
    [100, 101, 99, 100],
    [100, 101, 99, 100], // signal bar (t = 1)
    [101, 103, 100, 102], // entry bar: open 101
  ]);
  const { trade } = simulateTrade("TST", c, 1, candidate({}), cfg());
  assert.equal(trade.entryPrice, 101, "must enter at the next open");
  assert.equal(trade.entryDate, "2026-01-03");
  assert.equal(trade.signalDate, "2026-01-02");
});

test("a BUY resolves at the target when the entry bar reaches it", () => {
  const c = bars([
    [100, 101, 99, 100],
    [100, 101, 99, 100],
    [101, 106, 100, 105], // high 106 >= target 105, low 100 > stop 97
  ]);
  const { trade } = simulateTrade("TST", c, 1, candidate({}), cfg());
  assert.equal(trade.outcome, "target");
  assert.equal(trade.exitPrice, 105);
});

test("both levels inside one bar resolves as a stop (pessimistic)", () => {
  const c = bars([
    [100, 101, 99, 100],
    [100, 101, 99, 100],
    [101, 106, 96, 100], // spans both target 105 and stop 97
  ]);
  const { trade } = simulateTrade("TST", c, 1, candidate({}), cfg());
  assert.equal(trade.outcome, "stop");
  assert.equal(trade.exitPrice, 97);
});

test("a trade with no level touch expires at the hold limit's close", () => {
  const c = bars([
    [100, 101, 99, 100],
    [100, 101, 99, 100],
    [101, 102, 100, 101],
    [101, 102, 100, 101],
    [101, 102, 100, 101],
  ]);
  const { trade } = simulateTrade("TST", c, 1, candidate({}), cfg({ maxHoldSessions: 2 }));
  assert.equal(trade.outcome, "expired");
  assert.equal(trade.exitPrice, 101, "expiry marks at the last bar's close");
  assert.equal(trade.holdSessions, 2);
});

test("costs are subtracted and R is net P&L over initial risk", () => {
  const c = bars([
    [100, 101, 99, 100],
    [100, 101, 99, 100],
    [101, 106, 100, 105],
  ]);
  const { trade } = simulateTrade("TST", c, 1, candidate({}), cfg({ costBps: 5, slippageBps: 5 }));
  const gross = ((105 - 101) / 101) * 100;
  assert.ok(Math.abs(trade.grossPct - gross) < 1e-9);
  assert.ok(Math.abs(trade.netPct - (gross - 0.15)) < 1e-9, "5bps + 2x5bps = 0.15%");
  const riskPct = (4 / 101) * 100;
  assert.ok(Math.abs(trade.rMultiple - trade.netPct / riskPct) < 1e-9);
});

test("a SELL is direction-aware: falling price is a gain", () => {
  const c = bars([
    [100, 101, 99, 100],
    [100, 101, 99, 100],
    [99, 100, 94, 95], // low 94 <= target 95, high 100 < stop 103
  ]);
  const cand = candidate({ finalSignal: "SELL", targetPrice: 95, stopLoss: 103 });
  const { trade } = simulateTrade("TST", c, 1, cand, cfg());
  assert.equal(trade.outcome, "target");
  assert.ok(trade.grossPct > 0, "a short into a fall is profitable");
});

test("breakeven management tightens the stop once 1R is reached", () => {
  const c = bars([
    [100, 101, 99, 100],
    [100, 101, 99, 100],
    [100, 110, 99, 108], // reaches 1R (risk 10) -> stop moves to 100
    [100, 101, 99, 100], // pulls back through entry -> stopped at breakeven
  ]);
  const cand = candidate({ targetPrice: 120, stopLoss: 90 });
  const { trade } = simulateTrade("TST", c, 1, cand, cfg({ breakevenAtR: 1, costBps: 0, slippageBps: 0 }));
  assert.equal(trade.outcome, "stop");
  assert.ok(Math.abs(trade.exitPrice - 100) < 1e-9, "exit at breakeven");
  assert.ok(Math.abs(trade.grossPct) < 1e-9, "zero gross at breakeven");
});

test("runBacktest never lets two positions in one symbol overlap", () => {
  const closes: number[] = [];
  for (let i = 0; i < 90; i++) closes.push(100 + i * 0.15);
  const candles: Candle[] = closes.map((c, i) => ({
    date: `2026-${String(1 + Math.floor(i / 28)).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
    open: c,
    high: c * 1.005,
    low: c * 0.995,
    close: c,
    volume: 5_000_000,
  }));
  const trades = runBacktest(new Map([["UP", candles]]), cfg(), undefined).sort((a, b) =>
    a.signalDate.localeCompare(b.signalDate)
  );
  for (let i = 1; i < trades.length; i++) {
    assert.ok(
      trades[i].signalDate > trades[i - 1].exitDate,
      `signal ${trades[i].signalDate} must follow exit ${trades[i - 1].exitDate}`
    );
  }
});

function risingSeries(n = 90): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const c = 100 + i * 0.15;
    return {
      date: `2026-${String(1 + Math.floor(i / 28)).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`,
      open: c,
      high: c * 1.005,
      low: c * 0.995,
      close: c,
      volume: 5_000_000,
    };
  });
}

test("maxNewPerDay caps entries per session across the whole universe", () => {
  const bars = new Map([
    ["A", risingSeries()],
    ["B", risingSeries()],
    ["C", risingSeries()],
  ]);
  const trades = runBacktest(bars, { maxNewPerDay: 1, directions: ["BUY"] }, undefined);
  const perDay = new Map<string, number>();
  for (const t of trades) perDay.set(t.entryDate, (perDay.get(t.entryDate) ?? 0) + 1);
  for (const [, count] of perDay) assert.ok(count <= 1, "at most one entry per session");
});

test("the directions filter excludes the other side", () => {
  const bars = new Map([["A", risingSeries()]]);
  const trades = runBacktest(bars, { directions: ["SELL"] }, undefined);
  assert.ok(trades.every((t) => t.direction === "SELL"));
});

/* ---------------- metrics ---------------- */

function trade(partial: Partial<BacktestTrade>): BacktestTrade {
  return {
    symbol: "TST",
    direction: "BUY",
    signalDate: "2026-01-01",
    entryDate: "2026-01-02",
    exitDate: "2026-01-05",
    entryPrice: 100,
    exitPrice: 100,
    targetPrice: 105,
    stopLoss: 97,
    outcome: "expired",
    holdSessions: 3,
    grossPct: 0,
    netPct: 0,
    rMultiple: 0,
    mfeR: 0,
    maeR: 0,
    engines: ["MACD_CROSS"],
    agreeCount: 1,
    enginesEvaluated: 5,
    confidence: "low",
    ...partial,
  };
}

test("summary reports expectancy in R and profit factor", () => {
  const s = summarizeTrades([
    trade({ rMultiple: 2, netPct: 4, outcome: "target" }),
    trade({ rMultiple: -1, netPct: -2, outcome: "stop" }),
    trade({ rMultiple: 1, netPct: 2, outcome: "target" }),
  ]);
  assert.equal(s.trades, 3);
  assert.equal(s.wins, 2);
  assert.ok(Math.abs(s.winRate - 66.6666) < 0.01);
  assert.ok(Math.abs(s.expectancyR - 2 / 3) < 1e-9);
  assert.equal(s.profitFactor, 3, "3R of profit over 1R of loss");
  assert.equal(s.byOutcome.target, 2);
  assert.equal(s.byOutcome.stop, 1);
});

test("profit factor is null when there are no losses", () => {
  const s = summarizeTrades([trade({ rMultiple: 1, netPct: 1 })]);
  assert.equal(s.profitFactor, null);
});

/* ---------------- portfolio ---------------- */

test("risk-based sizing compounds equity and tracks drawdown", () => {
  const trades = [
    trade({ entryDate: "2026-01-02", exitDate: "2026-01-05", rMultiple: 1 }),
    trade({ entryDate: "2026-01-06", exitDate: "2026-01-09", rMultiple: -1 }),
  ];
  const p = simulatePortfolio(trades, { startingEquity: 1000, riskPerTradePct: 10, maxConcurrentPositions: 10 });
  // +10% -> 1100, then -10% of 1100 -> 990.
  assert.ok(Math.abs(p.endingEquity - 990) < 1e-6);
  assert.ok(Math.abs(p.totalReturnPct - -1) < 1e-6);
  assert.ok(Math.abs(p.maxDrawdownPct - (110 / 1100) * 100) < 1e-6);
});

test("the concurrency cap refuses overlapping entries", () => {
  const trades = [
    trade({ symbol: "A", entryDate: "2026-01-02", exitDate: "2026-01-10", rMultiple: 1 }),
    trade({ symbol: "B", entryDate: "2026-01-02", exitDate: "2026-01-10", rMultiple: 1 }),
  ];
  const p = simulatePortfolio(trades, { startingEquity: 1000, riskPerTradePct: 10, maxConcurrentPositions: 1 });
  assert.equal(p.taken, 1);
  assert.equal(p.skippedConcurrent, 1);
});

test("benchmark return is measured over the traded window", () => {
  const trades = [trade({ entryDate: "2026-01-02", exitDate: "2026-01-05", rMultiple: 0 })];
  const benchmark = bars([
    [100, 100, 100, 100], // 01-01
    [100, 100, 100, 100], // 01-02 entry
    [100, 100, 100, 100],
    [100, 100, 100, 100],
    [110, 110, 110, 110], // 01-05 exit
    [120, 120, 120, 120],
  ]);
  const p = simulatePortfolio(trades, { startingEquity: 1000, riskPerTradePct: 10, maxConcurrentPositions: 10 }, benchmark);
  assert.ok(Math.abs((p.benchmarkReturnPct as number) - 10) < 1e-6);
});

/* ---------------- attribution ---------------- */

test("engine attribution counts a trade once per backing engine", () => {
  const rows = attribute(
    [
      trade({ engines: ["MACD_CROSS", "RSI_REVERSAL"], rMultiple: 2, netPct: 4 }),
      trade({ engines: ["MACD_CROSS"], rMultiple: -1, netPct: -2 }),
    ],
    byEngine
  );
  const macd = rows.find((r) => r.key === "MACD_CROSS")!;
  const rsi = rows.find((r) => r.key === "RSI_REVERSAL")!;
  assert.equal(macd.trades, 2);
  assert.equal(rsi.trades, 1);
  assert.ok(Math.abs(rsi.expectancyR - 2) < 1e-9);
});

test("direction attribution partitions trades", () => {
  const rows = attribute(
    [trade({ direction: "BUY" }), trade({ direction: "SELL" })],
    byDirection
  );
  assert.equal(rows.reduce((s, r) => s + r.trades, 0), 2);
});

/* ---------------- excursions & walk-forward ---------------- */

test("excursion stats summarize MFE and MAE percentiles", () => {
  const ex = excursionStats([
    trade({ mfeR: 1, maeR: 0.2 }),
    trade({ mfeR: 2, maeR: 0.5 }),
    trade({ mfeR: 3, maeR: 1.0 }),
  ]);
  assert.equal(ex.trades, 3);
  assert.ok(Math.abs(ex.mfeR.mean - 2) < 1e-9);
  assert.ok(Math.abs(ex.mfeR.p50 - 2) < 1e-9);
  assert.ok(Math.abs(ex.maeR.p50 - 0.5) < 1e-9);
});

test("walk-forward tests only on windows that follow their training window", () => {
  const bars = new Map([
    ["A", risingSeries(120)],
    ["B", risingSeries(120)],
  ]);
  const wf = walkForward(bars, undefined, {
    trainSessions: 40,
    testSessions: 20,
    base: { directions: ["BUY"] },
  });
  assert.ok(wf.folds.length >= 2, "expected multiple folds");
  for (const f of wf.folds) {
    assert.ok(f.testStart > f.trainEnd, "out-of-sample window must follow training");
    assert.ok(f.testStart <= f.testEnd);
  }
  assert.equal(
    wf.trades.length,
    wf.folds.reduce((s, f) => s + f.testTrades, 0),
    "returned trades must be exactly the concatenated test trades"
  );
});
