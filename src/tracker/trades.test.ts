import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TrackedTrade } from "./trades.js";

// The tracker reads its JSON files at module load, so point it at an empty
// directory before importing. Each test file runs in its own process.
process.env.SWINGMAN_DATA_DIR = mkdtempSync(join(tmpdir(), "swingman-tracker-"));

const { applyBarsToTrade, sessionsBetween } = await import("./trades.js");

function baseTrade(overrides: Partial<TrackedTrade> = {}): TrackedTrade {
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
    openedAt: "2026-01-02T21:00:00.000Z",
    signalDate: "2026-01-02",
    entryDate: "2026-01-02",
    entryBasis: "signal_close",
    lastPrice: 100,
    lastPricedAt: null,
    lastSpreadPct: null,
    pnlPct: 0,
    netPnlPct: 0,
    status: "open",
    resolvedAt: null,
    resolvePrice: null,
    daysOpen: 0,
    lastSessionDate: "2026-01-02",
    scanId: "scan-1",
    ...overrides,
  };
}

const bar = (date: string, open: number, high: number, low: number, close: number) => ({
  date,
  open,
  high,
  low,
  close,
});

test("a provisional entry waits for the next session's open", () => {
  const trade = baseTrade();
  const result = applyBarsToTrade(trade, [bar("2026-01-02", 99, 101, 98, 100)], "2026-01-02");
  assert.equal(result.filled, false);
  assert.equal(trade.status, "open");
  assert.equal(trade.entryPrice, 100, "the signal close is not replaced without a later bar");
});

test("entry fills at the next open and a later bar resolves the target", () => {
  const trade = baseTrade();
  const result = applyBarsToTrade(
    trade,
    [
      bar("2026-01-02", 99, 101, 98, 100),
      bar("2026-01-05", 101, 102, 100, 101),
      bar("2026-01-06", 101, 111, 100, 110),
    ],
    "2026-01-06"
  );
  assert.equal(result.filled, true);
  assert.equal(trade.entryBasis, "next_open");
  assert.equal(trade.entryPrice, 101);
  assert.equal(trade.entryDate, "2026-01-05");
  assert.equal(trade.status, "target_hit");
  assert.equal(trade.resolvePrice, 110);
  assert.equal(trade.pnlPct, 8.91);
  assert.equal(trade.netPnlPct, 8.76);
});

test("a target touched on the entry bar is resolved", () => {
  const trade = baseTrade();
  applyBarsToTrade(
    trade,
    [bar("2026-01-05", 101, 111, 100, 110)],
    "2026-01-05"
  );
  assert.equal(trade.status, "target_hit");
  assert.equal(trade.resolvePrice, 110);
});

test("when one bar spans both levels the stop wins", () => {
  const trade = baseTrade();
  applyBarsToTrade(
    trade,
    [bar("2026-01-05", 101, 111, 94, 100)],
    "2026-01-05"
  );
  assert.equal(trade.status, "stop_hit");
  assert.equal(trade.resolvePrice, 95);
  assert.equal(trade.pnlPct, -5.94);
  assert.equal(trade.netPnlPct, -6.09);
});

test("a trade with no level touch expires after its horizon", () => {
  const trade = baseTrade({ expectedDays: 1 });
  applyBarsToTrade(
    trade,
    [
      bar("2026-01-05", 101, 102, 100, 101),
      bar("2026-01-06", 101, 103, 100, 102),
    ],
    "2026-01-07"
  );
  assert.equal(trade.status, "expired");
  assert.equal(trade.resolvePrice, 102);
  assert.equal(trade.pnlPct, 0.99);
  assert.equal(trade.netPnlPct, 0.84);
});

test("a touch after the hold window does not resurrect an expired trade", () => {
  const trade = baseTrade({ expectedDays: 1 });
  applyBarsToTrade(
    trade,
    [
      bar("2026-01-05", 101, 102, 100, 101),
      bar("2026-01-06", 101, 102, 100, 100),
      bar("2026-01-07", 101, 120, 100, 119),
    ],
    "2026-01-07"
  );
  assert.equal(trade.status, "expired");
  assert.equal(trade.resolvePrice, 100, "expires on the first bar past the horizon");
});

test("SELL trades resolve on the downside", () => {
  const trade = baseTrade({
    direction: "SELL",
    targetPrice: 90,
    stopLoss: 105,
  });
  applyBarsToTrade(
    trade,
    [bar("2026-01-05", 100, 101, 89, 90)],
    "2026-01-05"
  );
  assert.equal(trade.status, "target_hit");
  assert.equal(trade.resolvePrice, 90);
  assert.equal(trade.pnlPct, 10);
  assert.equal(trade.netPnlPct, 9.85);
});

test("legacy trades are not re-entered but still resolve from bars", () => {
  const trade = baseTrade({
    entryBasis: "legacy",
    entryPrice: 100,
    entryDate: "2026-01-02",
  });
  applyBarsToTrade(
    trade,
    [bar("2026-01-05", 101, 111, 100, 110)],
    "2026-01-05"
  );
  assert.equal(trade.entryPrice, 100, "legacy entry must not be rewritten");
  assert.equal(trade.status, "target_hit");
  assert.equal(trade.resolvePrice, 110);
});

test("sessionsBetween counts weekdays and respects holidays", () => {
  assert.equal(sessionsBetween("2026-01-05", "2026-01-09"), 5);
  assert.equal(sessionsBetween("2026-01-09", "2026-01-12"), 2);
  assert.equal(sessionsBetween("2026-01-10", "2026-01-11"), 0);
  assert.equal(sessionsBetween("2026-01-09", "2026-01-05"), 0);
});
