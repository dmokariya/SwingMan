/**
 * Live-vs-SPY comparison for the closed-trade ledger.
 *
 * The live tracker has no position sizing of its own, so this maps resolved
 * trades onto the same R-based portfolio model the backtester uses: 1% risk per
 * trade, at most 10 concurrent positions. It is a simulation of the ledger's
 * own signals, not the user's account.
 */
import { simulatePortfolio, type BacktestTrade } from "../engine/backtest.js";
import type { Candle } from "../engine/signals.js";
import type { TrackedTrade } from "./trades.js";
import { utcToEtDate } from "../engine/calendar.js";

export interface LivePerformance {
  closedTrades: number;
  startingEquity: number;
  endingEquity: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  benchmarkReturnPct: number | null;
  excessReturnPct: number | null;
  taken: number;
  skippedConcurrent: number;
  riskPerTradePct: number;
  maxConcurrentPositions: number;
  from: string | null;
  to: string | null;
}

export interface LivePerformanceOptions {
  startingEquity: number;
  riskPerTradePct: number;
  maxConcurrentPositions: number;
}

export const DEFAULT_LIVE_PERFORMANCE_OPTIONS: LivePerformanceOptions = {
  startingEquity: 100_000,
  riskPerTradePct: 1,
  maxConcurrentPositions: 10,
};

/**
 * Map a resolved live trade into the backtester's trade shape. Returns null
 * for rows with unusable risk or dates so they cannot corrupt the simulation.
 */
function toBacktestTrade(t: TrackedTrade): BacktestTrade | null {
  if (t.status === "open") return null;
  if (!t.entryDate || !Number.isFinite(t.entryPrice) || !Number.isFinite(t.stopLoss)) {
    return null;
  }
  const riskPct = t.entryPrice
    ? (Math.abs(t.entryPrice - t.stopLoss) / t.entryPrice) * 100
    : 0;
  if (!(riskPct > 0)) return null;

  const exitDate =
    t.lastSessionDate ??
    (t.resolvedAt ? utcToEtDate(t.resolvedAt) : t.entryDate) ??
    t.entryDate;
  if (!exitDate || exitDate < t.entryDate) return null;

  const netPct = t.netPnlPct ?? t.pnlPct;
  return {
    symbol: t.symbol,
    direction: t.direction,
    signalDate: t.signalDate ?? t.entryDate,
    entryDate: t.entryDate,
    exitDate,
    entryPrice: t.entryPrice,
    exitPrice: t.resolvePrice ?? t.lastPrice,
    targetPrice: t.targetPrice,
    stopLoss: t.stopLoss,
    outcome:
      t.status === "target_hit" ? "target" : t.status === "stop_hit" ? "stop" : "expired",
    holdSessions: t.daysOpen,
    grossPct: t.pnlPct,
    netPct,
    rMultiple: netPct / riskPct,
    mfeR: 0,
    maeR: 0,
    engines: t.engines,
    agreeCount: t.agreeCount,
    enginesEvaluated: t.enginesEvaluated,
    confidence: t.confidence ?? "low",
  };
}

export function computeLivePerformance(
  trades: TrackedTrade[],
  spyBars: Candle[],
  options: LivePerformanceOptions = DEFAULT_LIVE_PERFORMANCE_OPTIONS
): LivePerformance | null {
  const mapped = trades
    .filter((t) => t.status !== "open")
    .map(toBacktestTrade)
    .filter((t): t is BacktestTrade => t !== null);
  if (mapped.length === 0) return null;

  const result = simulatePortfolio(mapped, options, spyBars);
  const from = mapped.reduce(
    (min, t) => (t.entryDate < min ? t.entryDate : min),
    mapped[0].entryDate
  );
  const to = mapped.reduce(
    (max, t) => (t.exitDate > max ? t.exitDate : max),
    mapped[0].exitDate
  );

  return {
    closedTrades: mapped.length,
    startingEquity: result.startingEquity,
    endingEquity: result.endingEquity,
    totalReturnPct: result.totalReturnPct,
    maxDrawdownPct: result.maxDrawdownPct,
    benchmarkReturnPct: result.benchmarkReturnPct,
    excessReturnPct: result.excessReturnPct,
    taken: result.taken,
    skippedConcurrent: result.skippedConcurrent,
    riskPerTradePct: options.riskPerTradePct,
    maxConcurrentPositions: options.maxConcurrentPositions,
    from,
    to,
  };
}
