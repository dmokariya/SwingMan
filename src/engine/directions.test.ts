import { test } from "node:test";
import assert from "node:assert/strict";
import { filterCandidates, parseDirections } from "./directions.js";
import type { Candidate } from "./signals.js";

function candidate(symbol: string, finalSignal: Candidate["finalSignal"]): Candidate {
  return {
    symbol,
    name: symbol,
    signals: [],
    finalSignal,
    agreeCount: 0,
    totalEngines: 0,
    enginesEvaluated: 5,
    currentPrice: 100,
    targetPrice: finalSignal === "CONFLICT" ? null : 110,
    stopLoss: finalSignal === "CONFLICT" ? null : 95,
    durationDays: finalSignal === "CONFLICT" ? null : 5,
    rewardRisk: finalSignal === "CONFLICT" ? null : 2,
    filtered: false,
    filterReason: null,
    confidence: "low",
    lastBarDate: "2026-01-02",
    barsUsed: 252,
    lastUpdated: "2026-01-02T21:00:00.000Z",
  };
}

test("direction parsing defaults to both sides and ignores junk", () => {
  assert.deepEqual([...parseDirections(undefined)].sort(), ["BUY", "SELL"]);
  assert.deepEqual([...parseDirections("buy")], ["BUY"]);
  assert.deepEqual([...parseDirections(" SELL , BUY , nope")].sort(), ["BUY", "SELL"]);
  assert.deepEqual([...parseDirections("nope")].sort(), ["BUY", "SELL"]);
});

test("a long-only filter keeps BUY and CONFLICT but drops SELL", () => {
  const allowed = parseDirections("BUY");
  const kept = filterCandidates(
    [candidate("A", "BUY"), candidate("B", "SELL"), candidate("C", "CONFLICT")],
    allowed
  );
  assert.deepEqual(kept.map((c) => c.symbol).sort(), ["A", "C"]);
});

test("both directions are a no-op", () => {
  const all = [candidate("A", "BUY"), candidate("B", "SELL")];
  assert.equal(filterCandidates(all, parseDirections(undefined)).length, 2);
});
