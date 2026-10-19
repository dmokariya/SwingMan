/**
 * Historical replay of the live signal logic.
 *
 * The point of this module is to give the scan a sample size it can never get
 * from live trading alone (the live ledger is still too small to be evidence).
 * It deliberately
 * calls the SAME `evaluate()` the live scan uses, so a backtest result is a
 * statement about the shipped strategy, not a re-implementation that can drift.
 *
 * Realism choices, each of which biases results in a defensible direction:
 *
 *  - **Entry at the next session's open.** Signals are computed from a completed
 *    close and cannot be acted on until the next open. Entering at the signal
 *    close would inspect the future.
 *  - **Costs are charged.** A round-trip commission/fee charge plus per-side
 *    slippage, in basis points, is subtracted from every trade. An edge that
 *    dies under friction should die here.
 *  - **Both a target and a stop inside one bar is a stop.** When a single bar's
 *    range covers both levels the intrabar path is unknowable; assuming the
 *    stop is the pessimistic, non-flattering read.
 *  - **One position per symbol at a time**, matching the live tracker's dedupe.
 *
 * Everything here is pure: bars in, trades out. The CLI lives in
 * scripts/backtest.ts and only handles I/O and printing.
 */
import { evaluate, type Candle, type Candidate, type Direction } from "./signals.js";

export interface BacktestConfig {
  /** Bars of history required before the first signal. Mirrors evaluate(). */
  warmup: number;
  /** Exit at the close once this many sessions have elapsed. */
  maxHoldSessions: number;
  /** Round-trip commission + regulatory fees, in basis points. */
  costBps: number;
  /** Price slippage on each side, in basis points. */
  slippageBps: number;
  /** Reject symbols whose average dollar volume is below this. */
  minDollarVolume: number;
  /** Only take longs when the benchmark is above its 200-DMA (and vice versa). */
  regimeGate: boolean;
  /** Require the symbol to out/under-perform the benchmark over N bars. 0 disables. */
  relativeStrengthBars: number;
  /** Trail the stop to breakeven once the trade reaches this many R. 0 disables. */
  breakevenAtR: number;
  /** Risk budget per trade, as a percent of equity, for the equity curve. */
  riskPerTradePct: number;
  /** Cap on simultaneously open positions. */
  maxConcurrentPositions: number;
  /** Directions allowed to be taken. */
  directions: Array<"BUY" | "SELL">;
  /** Per-engine vote weights. null keeps the engines equally weighted. */
  weights: Record<string, number> | null;
  /** Minimum raw engines backing a signal for it to be eligible. */
  minAgreeCount: number;
  /** Cross-sectional cap: at most this many new entries per session. 0 = unlimited. */
  maxNewPerDay: number;
  /** At most this many simultaneously open positions. 0 = unlimited. */
  maxOpenPositions: number;
  /** Exit geometry, in ATR multiples (see signals.LevelParams). */
  targetAtr: number;
  minRiskAtr: number;
  minRewardRisk: number;
  /** Restrict signal generation to this date window (ISO, inclusive). */
  startDate: string | null;
  endDate: string | null;
  /** Weights used only to RANK signals; falls back to `weights`. */
  rankWeights: Record<string, number> | null;
}

export const DEFAULT_BACKTEST_CONFIG: BacktestConfig = {
  warmup: 60,
  maxHoldSessions: 10,
  costBps: 5,
  slippageBps: 5,
  minDollarVolume: 0,
  regimeGate: false,
  directions: ["BUY", "SELL"],
  weights: null,
  minAgreeCount: 1,
  maxNewPerDay: 0,
  maxOpenPositions: 0,
  targetAtr: 2.5,
  minRiskAtr: 1,
  minRewardRisk: 1,
  startDate: null,
  endDate: null,
  rankWeights: null,
  relativeStrengthBars: 0,
  breakevenAtR: 0,
  riskPerTradePct: 1,
  maxConcurrentPositions: 10,
};

export type Outcome = "target" | "stop" | "expired";

export interface BacktestTrade {
  symbol: string;
  direction: Direction;
  signalDate: string;
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  exitPrice: number;
  targetPrice: number;
  stopLoss: number;
  outcome: Outcome;
  /** Sessions between the signal bar and the exit bar. */
  holdSessions: number;
  /** P&L percent before costs. */
  grossPct: number;
  /** P&L percent after costs. */
  netPct: number;
  /** Net P&L divided by the initial risk (entry -> stop), i.e. R. */
  rMultiple: number;
  /** Maximum favourable excursion over the hold window, in R. */
  mfeR: number;
  /** Maximum adverse excursion over the hold window, in R (positive number). */
  maeR: number;
  engines: string[];
  agreeCount: number;
  enginesEvaluated: number;
  confidence: Candidate["confidence"];
}

/** Rolling simple moving average, aligned to the input (null before the window fills). */
function rollingSma(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

interface Benchmark {
  index: Map<string, number>;
  closes: number[];
  sma200: (number | null)[];
}

function buildBenchmark(benchmark: Candle[]): Benchmark {
  const closes = benchmark.map((c) => c.close);
  const index = new Map<string, number>();
  benchmark.forEach((c, i) => index.set(c.date, i));
  return { index, closes, sma200: rollingSma(closes, 200) };
}

/** Average dollar volume over the `bars` sessions ending at index `t`. */
function avgDollarVolume(candles: Candle[], t: number, bars: number): number {
  const from = Math.max(0, t - bars + 1);
  let sum = 0;
  for (let i = from; i <= t; i++) sum += candles[i].close * candles[i].volume;
  return sum / (t - from + 1);
}

/**
 * Whether the filters allow this candidate at bar `t`.
 * Filters are opt-in so the CLI can measure each one's marginal effect.
 */
function passesFilters(
  candles: Candle[],
  t: number,
  direction: Direction,
  config: BacktestConfig,
  benchmark: Benchmark | undefined
): boolean {
  if (config.minDollarVolume > 0) {
    if (avgDollarVolume(candles, t, 20) < config.minDollarVolume) return false;
  }

  if (config.regimeGate) {
    if (!benchmark) return false;
    const bi = benchmark.index.get(candles[t].date);
    if (bi === undefined) return false;
    const ma = benchmark.sma200[bi];
    if (ma === null) return false;
    const riskOn = benchmark.closes[bi] > ma;
    if (direction === "BUY" && !riskOn) return false;
    if (direction === "SELL" && riskOn) return false;
  }

  if (config.relativeStrengthBars > 0) {
    if (!benchmark) return false;
    const look = config.relativeStrengthBars;
    if (t < look) return false;
    const bi = benchmark.index.get(candles[t].date);
    if (bi === undefined || bi < look) return false;
    const symRet = candles[t].close / candles[t - look].close - 1;
    const benchRet = benchmark.closes[bi] / benchmark.closes[bi - look] - 1;
    if (direction === "BUY" && symRet <= benchRet) return false;
    if (direction === "SELL" && symRet >= benchRet) return false;
  }

  return true;
}

/**
 * Simulate one candidate forward from the next session's open. Exported so the
 * exit/cost arithmetic can be pinned by a unit test with a hand-built candidate,
 * independent of whether `evaluate` happens to fire on synthetic data.
 */
export function simulateTrade(
  symbol: string,
  candles: Candle[],
  t: number,
  candidate: Candidate,
  config: BacktestConfig
): { trade: BacktestTrade; exitIdx: number } {
  const direction = candidate.finalSignal as Direction;
  const target = candidate.targetPrice as number;
  const initialStop = candidate.stopLoss as number;

  const entryIdx = t + 1;
  const entryPrice = candles[entryIdx].open;
  let stopLevel = initialStop;
  const initialRisk = Math.abs(entryPrice - initialStop);

  let outcome: Outcome | null = null;
  let exitIdx = entryIdx;
  let exitPrice = entryPrice;

  const lastIdx = Math.min(candles.length - 1, t + config.maxHoldSessions);
  const isBuy = direction === "BUY";
  let maxHigh = -Infinity;
  let minLow = Infinity;
  for (let i = entryIdx; i <= lastIdx; i++) {
    const bar = candles[i];
    maxHigh = Math.max(maxHigh, bar.high);
    minLow = Math.min(minLow, bar.low);
    const hitStop = isBuy ? bar.low <= stopLevel : bar.high >= stopLevel;
    const hitTarget = isBuy ? bar.high >= target : bar.low <= target;

    if (hitStop) {
      // Pessimistic when both fire in one bar: no intrabar path is knowable.
      outcome = "stop";
      exitPrice = stopLevel;
      exitIdx = i;
      break;
    }
    if (hitTarget) {
      outcome = "target";
      exitPrice = target;
      exitIdx = i;
      break;
    }

    // Breakeven management acts on the close of a bar that reached the trigger.
    if (config.breakevenAtR > 0 && initialRisk > 0) {
      const favoured = isBuy ? bar.high - entryPrice : entryPrice - bar.low;
      if (favoured >= config.breakevenAtR * initialRisk) {
        stopLevel = isBuy ? Math.max(stopLevel, entryPrice) : Math.min(stopLevel, entryPrice);
      }
    }
  }

  if (!outcome) {
    outcome = "expired";
    exitIdx = lastIdx;
    exitPrice = candles[lastIdx].close;
  }

  const grossPct =
    direction === "BUY"
      ? ((exitPrice - entryPrice) / entryPrice) * 100
      : ((entryPrice - exitPrice) / entryPrice) * 100;
  const costPct = (config.costBps + 2 * config.slippageBps) / 100;
  const netPct = grossPct - costPct;
  const riskPct = (initialRisk / entryPrice) * 100;
  // Excursions in R over the hold window, the raw material for exit fitting.
  const mfeR = initialRisk > 0 ? Math.max(0, (isBuy ? maxHigh - entryPrice : entryPrice - minLow) / initialRisk) : 0;
  const maeR = initialRisk > 0 ? Math.max(0, (isBuy ? entryPrice - minLow : maxHigh - entryPrice) / initialRisk) : 0;

  const trade: BacktestTrade = {
    symbol,
    direction,
    signalDate: candles[t].date,
    entryDate: candles[entryIdx].date,
    exitDate: candles[exitIdx].date,
    entryPrice,
    exitPrice,
    targetPrice: target,
    stopLoss: initialStop,
    outcome,
    holdSessions: exitIdx - t,
    grossPct,
    netPct,
    rMultiple: riskPct > 0 ? netPct / riskPct : 0,
    mfeR,
    maeR,
    engines: candidate.signals.filter((s) => s.signal === direction).map((s) => s.engine),
    agreeCount: candidate.agreeCount,
    enginesEvaluated: candidate.enginesEvaluated,
    confidence: candidate.confidence,
  };
  return { trade, exitIdx };
}

/** An eligible signal, before portfolio selection. */
interface RawSignal {
  symbol: string;
  t: number;
  date: string;
  candidate: Candidate;
  /** Weighted backing: engines may count for more or less than 1. */
  score: number;
}

function scoreOf(candidate: Candidate, weights: Record<string, number> | null): number {
  const direction = candidate.finalSignal;
  return candidate.signals
    .filter((s) => s.signal === direction)
    .reduce((sum, s) => sum + (weights?.[s.engine] ?? 1), 0);
}

/**
 * Evaluate every symbol on every session and keep the signals the config allows.
 * This is the expensive pass; selection happens afterwards on the collected set.
 */
function generateSignals(
  bars: Map<string, Candle[]>,
  cfg: BacktestConfig,
  bench: Benchmark | undefined
): RawSignal[] {
  const levels = {
    targetAtr: cfg.targetAtr,
    minRiskAtr: cfg.minRiskAtr,
    minRewardRisk: cfg.minRewardRisk,
  };
  const rankWeights = cfg.rankWeights ?? cfg.weights;
  const out: RawSignal[] = [];
  for (const [symbol, candles] of bars) {
    if (candles.length < cfg.warmup + 2) continue;
    for (let t = cfg.warmup; t < candles.length - 1; t++) {
      const date = candles[t].date;
      if (cfg.startDate && date < cfg.startDate) continue;
      if (cfg.endDate && date > cfg.endDate) continue;
      const candidate = evaluate(symbol, symbol, candles.slice(0, t + 1), cfg.weights ?? undefined, levels);
      if (!candidate || candidate.finalSignal === "CONFLICT" || candidate.filtered) continue;
      const direction = candidate.finalSignal;
      if (!cfg.directions.includes(direction)) continue;
      if (candidate.agreeCount < cfg.minAgreeCount) continue;
      if (!passesFilters(candles, t, direction, cfg, bench)) continue;
      out.push({
        symbol,
        t,
        date,
        candidate,
        score: scoreOf(candidate, rankWeights),
      });
    }
  }
  return out;
}

/**
 * Replay the strategy over pre-fetched daily bars.
 *
 * Signals are ranked chronologically (strongest first within a session) and
 * selected subject to the cross-sectional and concurrency caps. With the default
 * caps of 0 (unlimited) and one direction set this reduces to "take every
 * eligible signal, one position per symbol at a time". `benchmark` (e.g. SPY) is
 * only needed when a benchmark-based filter is enabled.
 */
export function runBacktest(
  bars: Map<string, Candle[]>,
  config: Partial<BacktestConfig> = {},
  benchmark?: Candle[]
): BacktestTrade[] {
  const cfg: BacktestConfig = { ...DEFAULT_BACKTEST_CONFIG, ...config };
  const bench = benchmark && benchmark.length ? buildBenchmark(benchmark) : undefined;

  const signals = generateSignals(bars, cfg, bench);
  signals.sort(
    (a, b) => a.date.localeCompare(b.date) || b.score - a.score || a.symbol.localeCompare(b.symbol)
  );

  const trades: BacktestTrade[] = [];
  const openExitBySymbol = new Map<string, string>();
  let openExits: string[] = [];
  let currentEntryDate = "";
  let takenToday = 0;

  for (const sig of signals) {
    const candles = bars.get(sig.symbol);
    if (!candles || sig.t + 1 >= candles.length) continue;
    const entryDate = candles[sig.t + 1].date;

    if (entryDate !== currentEntryDate) {
      currentEntryDate = entryDate;
      takenToday = 0;
    }

    // A slot frees once its exit session is strictly before this entry session.
    openExits = openExits.filter((exit) => exit >= entryDate);
    const symbolExit = openExitBySymbol.get(sig.symbol);
    if (symbolExit !== undefined && symbolExit >= entryDate) continue;
    if (cfg.maxOpenPositions > 0 && openExits.length >= cfg.maxOpenPositions) continue;
    if (cfg.maxNewPerDay > 0 && takenToday >= cfg.maxNewPerDay) continue;

    const { trade } = simulateTrade(sig.symbol, candles, sig.t, sig.candidate, cfg);
    trades.push(trade);
    openExitBySymbol.set(sig.symbol, trade.exitDate);
    openExits.push(trade.exitDate);
    takenToday++;
  }

  return trades;
}

/* ------------------------------------------------------------------ *
 * Performance metrics
 * ------------------------------------------------------------------ */

export interface PerformanceSummary {
  trades: number;
  wins: number;
  winRate: number;
  avgWinnerPct: number;
  avgLoserPct: number;
  /** Mean net P&L in percent. */
  expectancyPct: number;
  /** Mean R-multiple: the risk-adjusted unit that makes results comparable. */
  expectancyR: number;
  totalR: number;
  /** Gross profit / gross loss, in R. Null when there are no losers. */
  profitFactor: number | null;
  avgHoldSessions: number;
  byOutcome: Record<Outcome, number>;
}

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function summarizeTrades(trades: BacktestTrade[]): PerformanceSummary {
  const winners = trades.filter((t) => t.netPct > 0);
  const losers = trades.filter((t) => t.netPct <= 0);
  const grossProfitR = winners.reduce((s, t) => s + t.rMultiple, 0);
  const grossLossR = Math.abs(losers.reduce((s, t) => s + t.rMultiple, 0));
  const byOutcome: Record<Outcome, number> = { target: 0, stop: 0, expired: 0 };
  for (const t of trades) byOutcome[t.outcome]++;

  return {
    trades: trades.length,
    wins: winners.length,
    winRate: trades.length ? (winners.length / trades.length) * 100 : 0,
    avgWinnerPct: mean(winners.map((t) => t.netPct)),
    avgLoserPct: mean(losers.map((t) => t.netPct)),
    expectancyPct: mean(trades.map((t) => t.netPct)),
    expectancyR: mean(trades.map((t) => t.rMultiple)),
    totalR: trades.reduce((s, t) => s + t.rMultiple, 0),
    profitFactor: grossLossR > 0 ? grossProfitR / grossLossR : null,
    avgHoldSessions: mean(trades.map((t) => t.holdSessions)),
    byOutcome,
  };
}

/* ------------------------------------------------------------------ *
 * Portfolio simulation: concurrency cap, risk-based sizing, drawdown
 * ------------------------------------------------------------------ */

export interface EquityPoint {
  date: string;
  equity: number;
}

export interface PortfolioResult {
  startingEquity: number;
  endingEquity: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  taken: number;
  skippedConcurrent: number;
  takenTrades: BacktestTrade[];
  curve: EquityPoint[];
  benchmarkReturnPct: number | null;
  excessReturnPct: number | null;
}

export interface PortfolioOptions {
  startingEquity: number;
  riskPerTradePct: number;
  maxConcurrentPositions: number;
}

/**
 * Walk trades chronologically, sizing each at a fixed fraction of equity
 * (so a full R loss costs `riskPerTradePct`), and refusing entries that would
 * breach the concurrency cap. This is what turns a list of R-multiples into an
 * equity curve and a drawdown.
 */
export function simulatePortfolio(
  trades: BacktestTrade[],
  opts: PortfolioOptions,
  benchmark?: Candle[]
): PortfolioResult {
  const ordered = [...trades].sort(
    (a, b) => a.entryDate.localeCompare(b.entryDate) || a.symbol.localeCompare(b.symbol)
  );

  let equity = opts.startingEquity;
  let peak = equity;
  let maxDrawdownPct = 0;
  let skippedConcurrent = 0;
  const openExits: string[] = [];
  const takenTrades: BacktestTrade[] = [];
  const curve: EquityPoint[] = [];

  for (const trade of ordered) {
    // A slot frees once a position's exit session is strictly before this entry.
    for (let i = openExits.length - 1; i >= 0; i--) {
      if (openExits[i] < trade.entryDate) openExits.splice(i, 1);
    }
    if (openExits.length >= opts.maxConcurrentPositions) {
      skippedConcurrent++;
      continue;
    }

    const riskDollars = (equity * opts.riskPerTradePct) / 100;
    equity += riskDollars * trade.rMultiple;
    openExits.push(trade.exitDate);
    takenTrades.push(trade);
    curve.push({ date: trade.exitDate, equity });
    peak = Math.max(peak, equity);
    maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - equity) / peak) * 100);
  }

  let benchmarkReturnPct: number | null = null;
  if (benchmark && benchmark.length && ordered.length) {
    const first = ordered[0].entryDate;
    const last = ordered[ordered.length - 1].exitDate;
    const start = benchmark.find((c) => c.date >= first);
    let end: Candle | undefined;
    for (const c of benchmark) if (c.date <= last) end = c;
    if (start && end) benchmarkReturnPct = (end.close / start.close - 1) * 100;
  }

  const totalReturnPct = (equity / opts.startingEquity - 1) * 100;
  return {
    startingEquity: opts.startingEquity,
    endingEquity: equity,
    totalReturnPct,
    maxDrawdownPct,
    taken: takenTrades.length,
    skippedConcurrent,
    takenTrades,
    curve,
    benchmarkReturnPct,
    excessReturnPct:
      benchmarkReturnPct === null ? null : totalReturnPct - benchmarkReturnPct,
  };
}

/* ------------------------------------------------------------------ *
 * Attribution: which engines / directions actually pay
 * ------------------------------------------------------------------ */

export interface AttributionRow {
  key: string;
  trades: number;
  winRate: number;
  expectancyR: number;
  expectancyPct: number;
}

/**
 * Group trades by one or more keys and summarize each group. A trade that
 * several keys claim (e.g. it was backed by three engines) contributes to each
 * of those rows, so engine rows overlap and their trade counts sum to more than
 * the number of trades.
 */
export function attribute(
  trades: BacktestTrade[],
  keysOf: (t: BacktestTrade) => string[]
): AttributionRow[] {
  const groups = new Map<string, BacktestTrade[]>();
  for (const t of trades) {
    for (const key of keysOf(t)) {
      const bucket = groups.get(key);
      if (bucket) bucket.push(t);
      else groups.set(key, [t]);
    }
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const s = summarizeTrades(group);
      return {
        key,
        trades: group.length,
        winRate: s.winRate,
        expectancyR: s.expectancyR,
        expectancyPct: s.expectancyPct,
      };
    })
    .sort((a, b) => b.expectancyR - a.expectancyR);
}

export const byEngine = (t: BacktestTrade): string[] => t.engines;
export const byDirection = (t: BacktestTrade): string[] => [t.direction];
export const byConfidence = (t: BacktestTrade): string[] => [t.confidence];
export const byOutcome = (t: BacktestTrade): string[] => [t.outcome];
export const byAgreement = (t: BacktestTrade): string[] => [`${t.agreeCount}/${t.enginesEvaluated}`];

/* ------------------------------------------------------------------ *
 * MAE/MFE excursion analysis
 * ------------------------------------------------------------------ */

export interface ExcursionSummary {
  mean: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
}

export interface ExcursionStats {
  trades: number;
  mfeR: ExcursionSummary;
  maeR: ExcursionSummary;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

function excursionSummary(values: number[]): ExcursionSummary {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
  return {
    mean,
    p10: percentile(sorted, 10),
    p25: percentile(sorted, 25),
    p50: percentile(sorted, 50),
    p75: percentile(sorted, 75),
    p90: percentile(sorted, 90),
  };
}

/**
 * How far trades actually travelled in favour (MFE) and against (MAE), in R.
 * The target should sit near the MFE that most trades reach; the stop must sit
 * beyond the MAE they routinely survive. This is the evidence for exit fitting.
 */
export function excursionStats(trades: BacktestTrade[]): ExcursionStats {
  return {
    trades: trades.length,
    mfeR: excursionSummary(trades.map((t) => t.mfeR)),
    maeR: excursionSummary(trades.map((t) => t.maeR)),
  };
}

/* ------------------------------------------------------------------ *
 * Exit fitting: grid-search target/stop/horizon on a training slice
 * ------------------------------------------------------------------ */

export interface ExitGrid {
  targetAtrs: number[];
  minRiskAtrs: number[];
  holdSessions: number[];
}

export const DEFAULT_EXIT_GRID: ExitGrid = {
  targetAtrs: [1.5, 2, 2.5, 3.5, 5],
  minRiskAtrs: [0.75, 1, 1.5],
  holdSessions: [5, 10, 15],
};

export interface ExitFitResult {
  targetAtr: number;
  minRiskAtr: number;
  maxHoldSessions: number;
  trades: number;
  winRate: number;
  expectancyR: number;
  totalR: number;
  maeP50: number;
  mfeP50: number;
}

/**
 * Grid-search exit geometry on an in-sample slice, ranked by expectancy in R.
 * Each cell re-runs the full strategy, so keep the slice and grid modest.
 */
export function fitExits(
  bars: Map<string, Candle[]>,
  benchmark: Candle[] | undefined,
  base: Partial<BacktestConfig>,
  grid: ExitGrid = DEFAULT_EXIT_GRID
): ExitFitResult[] {
  const results: ExitFitResult[] = [];
  for (const targetAtr of grid.targetAtrs) {
    for (const minRiskAtr of grid.minRiskAtrs) {
      for (const maxHoldSessions of grid.holdSessions) {
        const trades = runBacktest(
          bars,
          { ...base, targetAtr, minRiskAtr, maxHoldSessions },
          benchmark
        );
        const s = summarizeTrades(trades);
        const ex = excursionStats(trades);
        results.push({
          targetAtr,
          minRiskAtr,
          maxHoldSessions,
          trades: trades.length,
          winRate: s.winRate,
          expectancyR: s.expectancyR,
          totalR: s.totalR,
          maeP50: ex.maeR.p50,
          mfeP50: ex.mfeR.p50,
        });
      }
    }
  }
  // Require a meaningful sample, then rank by expectancy.
  return results
    .filter((r) => r.trades >= 30)
    .sort((a, b) => b.expectancyR - a.expectancyR);
}

/* ------------------------------------------------------------------ *
 * Walk-forward validation
 * ------------------------------------------------------------------ */

export interface WalkForwardOptions {
  /** Training window length, in sessions. */
  trainSessions: number;
  /** Testing (out-of-sample) window length, in sessions. */
  testSessions: number;
  /** Base config applied to every fold. */
  base?: Partial<BacktestConfig>;
  /** Fit exit geometry on each training slice before testing. */
  fitLevels?: boolean;
  /** Grid for exit fitting when fitLevels is set. */
  grid?: ExitGrid;
}

export interface WalkForwardFold {
  trainStart: string;
  trainEnd: string;
  testStart: string;
  testEnd: string;
  weights: Record<string, number> | null;
  targetAtr: number | null;
  minRiskAtr: number | null;
  maxHoldSessions: number | null;
  trainTrades: number;
  testTrades: number;
  testExpectancyR: number;
}

export interface WalkForwardResult {
  folds: WalkForwardFold[];
  /** Concatenated OUT-OF-SAMPLE trades, one per fold. */
  trades: BacktestTrade[];
  summary: PerformanceSummary;
  benchmarkReturnPct: number | null;
}

/** Expected-R weights: engines that paid on the training slice get their expectancy. */
function fitWeights(trainTrades: BacktestTrade[]): Record<string, number> | null {
  const rows = attribute(trainTrades, byEngine);
  const weights: Record<string, number> = {};
  for (const row of rows) weights[row.key] = Math.max(0, row.expectancyR);
  const anyPositive = Object.values(weights).some((v) => v > 0);
  return anyPositive ? weights : null;
}

/** Union of all bar dates, ascending. */
function dateAxis(bars: Map<string, Candle[]>): string[] {
  const set = new Set<string>();
  for (const candles of bars.values()) for (const c of candles) set.add(c.date);
  return [...set].sort();
}

function benchmarkReturn(benchmark: Candle[] | undefined, from: string, to: string): number | null {
  if (!benchmark || !benchmark.length) return null;
  const start = benchmark.find((c) => c.date >= from);
  let end: Candle | undefined;
  for (const c of benchmark) if (c.date <= to) end = c;
  if (!start || !end) return null;
  return (end.close / start.close - 1) * 100;
}

/**
 * Rolling walk-forward: fit weights (and optionally exits) on each training
 * window, then trade the following untouched test window with those parameters.
 * The returned trades are strictly out-of-sample, so the summary is the honest
 * number, not the in-sample fit.
 */
export function walkForward(
  bars: Map<string, Candle[]>,
  benchmark: Candle[] | undefined,
  opts: WalkForwardOptions
): WalkForwardResult {
  const dates = dateAxis(bars);
  const base = opts.base ?? {};
  const folds: WalkForwardFold[] = [];
  const testTrades: BacktestTrade[] = [];

  let testStartIdx = opts.trainSessions;
  let firstTestStart: string | null = null;
  let lastTestEnd: string | null = null;

  while (testStartIdx < dates.length) {
    const trainStart = dates[Math.max(0, testStartIdx - opts.trainSessions)];
    const trainEnd = dates[testStartIdx - 1];
    const testEndIdx = Math.min(dates.length - 1, testStartIdx + opts.testSessions - 1);
    const testStart = dates[testStartIdx];
    const testEnd = dates[testEndIdx];

    // Fit on the training slice only.
    const trainTrades = runBacktest(
      bars,
      { ...base, startDate: trainStart, endDate: trainEnd, weights: null, rankWeights: null },
      benchmark
    );
    const weights = fitWeights(trainTrades);

    let targetAtr: number | null = null;
    let minRiskAtr: number | null = null;
    let maxHoldSessions: number | null = null;
    if (opts.fitLevels) {
      const fits = fitExits(
        bars,
        benchmark,
        { ...base, startDate: trainStart, endDate: trainEnd, weights, rankWeights: weights },
        opts.grid
      );
      if (fits.length) {
        targetAtr = fits[0].targetAtr;
        minRiskAtr = fits[0].minRiskAtr;
        maxHoldSessions = fits[0].maxHoldSessions;
      }
    }

    const testConfig: Partial<BacktestConfig> = {
      ...base,
      startDate: testStart,
      endDate: testEnd,
      weights,
      rankWeights: weights,
    };
    if (targetAtr !== null) testConfig.targetAtr = targetAtr;
    if (minRiskAtr !== null) testConfig.minRiskAtr = minRiskAtr;
    if (maxHoldSessions !== null) testConfig.maxHoldSessions = maxHoldSessions;

    const foldTrades = runBacktest(bars, testConfig, benchmark);
    const fs = summarizeTrades(foldTrades);
    testTrades.push(...foldTrades);

    folds.push({
      trainStart,
      trainEnd,
      testStart,
      testEnd,
      weights,
      targetAtr,
      minRiskAtr,
      maxHoldSessions,
      trainTrades: trainTrades.length,
      testTrades: foldTrades.length,
      testExpectancyR: fs.expectancyR,
    });

    if (firstTestStart === null) firstTestStart = testStart;
    lastTestEnd = testEnd;
    testStartIdx += opts.testSessions;
  }

  const summary = summarizeTrades(testTrades);
  return {
    folds,
    trades: testTrades,
    summary,
    benchmarkReturnPct:
      firstTestStart && lastTestEnd ? benchmarkReturn(benchmark, firstTestStart, lastTestEnd) : null,
  };
}
