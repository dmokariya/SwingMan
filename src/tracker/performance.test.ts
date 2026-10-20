import { test } from "node:test";
import assert from "node:assert/strict";
import { computeLivePerformance } from "./performance.js";
import type { TrackedTrade } from "./trades.js";

function trade(overrides: Partial<TrackedTrade> = {}): TrackedTrade {
  return {
    id: "TEST-BUY-1",
    symbol: "TEST",
    name: "Test Corp",
    direction: "BUY",
    entryPrice: 100,
    targetPrice: 110,
    stopLoss: 95,
    expectedDays: 5,
    agreeCount: 3,
    totalEngines: 5,
    enginesEvaluated: 5,
    engines: ["ENGINE"],
    confidence: "high",
    openedAt: "2026-01-05T14:30:00.000Z",
    signalDate: "2026-01-02",
    entryDate: "2026-01-05",
    entryBasis: "next_open",
    lastPrice: 110,
    lastPricedAt: "2026-01-06T21:00:00.000Z",
    lastSpreadPct: 0.1,
    pnlPct: 10,
    netPnlPct: 9.85,
    status: "target_hit",
    resolvedAt: "2026-01-06T21:00:00.000Z",
    resolvePrice: 110,
    daysOpen: 1,
    lastSessionDate: "2026-01-06",
    scanId: "scan-1",
    ...overrides,
  };
}

const spy = [
  { date: "2026-01-05", open: 400, high: 400, low: 400, close: 400, volume: 0 },
  { date: "2026-01-06", open: 410, high: 410, low: 410, close: 410, volume: 0 },
];

test("closed live trades are simulated at 1% risk and compared to SPY", () => {
  const perf = computeLivePerformance([trade()], spy);
  assert.ok(perf);
  assert.equal(perf.closedTrades, 1);
  assert.equal(perf.taken, 1);
  // 9.85% net on a 5% risk = 1.97R; 1% of $100k = $1,000 -> +$1,970.
  assert.ok(Math.abs(perf.totalReturnPct - 1.97) < 0.01, String(perf.totalReturnPct));
  assert.ok(
    Math.abs((perf.benchmarkReturnPct ?? 0) - 2.5) < 0.0001,
    String(perf.benchmarkReturnPct)
  );
  assert.ok((perf.excessReturnPct ?? 0) < 0, "should trail SPY in this fixture");
  assert.equal(perf.from, "2026-01-05");
  assert.equal(perf.to, "2026-01-06");
});

test("no closed trades means no performance comparison", () => {
  assert.equal(computeLivePerformance([trade({ status: "open" })], spy), null);
});
