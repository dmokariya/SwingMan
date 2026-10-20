/**
 * The narrative is pure text generation from live state, so it is tested with
 * hand-built inputs rather than the running server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildNarrative, type NarrativeInput } from "./narrative.js";

function input(partial: Partial<NarrativeInput>): NarrativeInput {
  return {
    nowISO: "2026-10-08T12:00:00Z",
    etDate: "2026-10-08",
    marketOpen: false,
    scan: null,
    candidates: [],
    regime: null,
    summary: {
      open: 0,
      targetHits: 0,
      stopHits: 0,
      expired: 0,
      resolved: 0,
      winRate: null,
      avgPnl: null,
      avgGrossPnl: null,
      avgWinPnl: null,
      avgLossPnl: null,
    },
    trades: [],
    scorecard: [],
    performance: null,
    ...partial,
  };
}

test("narrative says nothing has run when there is no scan", () => {
  const n = buildNarrative(input({}));
  assert.match(n.headline, /No scan has run yet/);
  assert.ok(n.expectations.length > 0, "still offers the standing expectation");
});

test("narrative summarizes the scan, regime and book in plain language", () => {
  const n = buildNarrative(
    input({
      scan: {
        generatedAt: new Date().toISOString(),
        feed: "sip",
        symbolsScanned: 503,
        symbolsRequested: 503,
        symbolsFailed: 0,
        candidateCount: 55,
        conflictCount: 4,
        filteredCount: 0,
        durationMs: 9600,
        lastBarDate: "2026-10-07",
      },
      regime: {
        benchmark: "SPY",
        close: 777.2,
        sma200: 718.6,
        riskOn: true,
        breadthAbove: 147,
        breadthTotal: 503,
        breadthPct: 29.2,
      },
      summary: {
        open: 158,
        targetHits: 2,
        stopHits: 3,
        expired: 0,
        resolved: 5,
        winRate: 40,
        avgPnl: -1.2,
        avgGrossPnl: -1.05,
        avgWinPnl: 12,
        avgLossPnl: -4,
      },
      trades: [],
    })
  );
  assert.match(n.headline, /55 candidates \(51 tradable, 0 filtered, 4 conflicts\)/);
  assert.ok(n.paragraphs.some((p) => /SIP feed/.test(p)), "mentions the feed");
  assert.ok(n.paragraphs.some((p) => /risk-on/.test(p)), "mentions the regime");
  assert.ok(n.paragraphs.some((p) => /narrow/i.test(p)), "interprets narrow breadth");
  assert.ok(n.paragraphs.some((p) => /win rate of 40%/.test(p)), "reports the record");
  assert.ok(
    n.expectations.some((p) => /no durable edge|walk-forward|break-even/.test(p)),
    "reports the honest backtest conclusion"
  );
  assert.ok(
    !n.expectations.some((p) => /lean long/i.test(p)),
    "does not turn an unvalidated in-sample result into a directional recommendation"
  );
});

test("narrative reports closed live performance against SPY", () => {
  const n = buildNarrative(
    input({
      performance: {
        closedTrades: 20,
        startingEquity: 100000,
        endingEquity: 101500,
        totalReturnPct: 1.5,
        maxDrawdownPct: 4.2,
        benchmarkReturnPct: 3.1,
        excessReturnPct: -1.6,
        taken: 18,
        skippedConcurrent: 2,
        riskPerTradePct: 1,
        maxConcurrentPositions: 10,
        from: "2026-01-05",
        to: "2026-02-05",
      },
    })
  );
  assert.ok(
    n.paragraphs.some((p) => /simulated \+1\.50% portfolio return/.test(p)),
    "reports the simulated live return"
  );
  assert.ok(n.paragraphs.some((p) => /SPY \+3\.10%/.test(p)), "reports the benchmark");
  assert.ok(
    n.expectations.some((p) => /behind SPY/.test(p)),
    "warns when the live book trails the index"
  );
});
