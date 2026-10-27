/**
 * Indicator math and the five signal engines.
 *
 * All functions here are pure and operate on completed daily bars only. The
 * in-progress session is removed upstream (see stripIncompleteSession) so a
 * signal cannot flip while the market is still open.
 */
import type { AlpacaBar } from "../auth/alpaca.js";
import {
  anchoredVwap,
  detectSweep,
  volumeProfileSignal,
  vwapSignal,
  type MinuteBar,
} from "./intraday.js";

export { toMinuteBars, type MinuteBar } from "./intraday.js";

export interface Candle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type Direction = "BUY" | "SELL";

/**
 * Exit geometry, in ATR multiples. Defaults are the shipped strategy; the
 * backtester overrides them to fit targets/stops to the data.
 */
export interface LevelParams {
  /** Target distance from entry, in ATR. */
  targetAtr: number;
  /** Minimum stop distance from entry, in ATR (noise buffer). */
  minRiskAtr: number;
  /** Reward/risk floor; also the risk ceiling (maxRisk = targetAtr / floor). */
  minRewardRisk: number;
}

export const DEFAULT_LEVELS: LevelParams = { targetAtr: 2.5, minRiskAtr: 1, minRewardRisk: 1 };

export interface EngineSignal {
  engine: string;
  signal: Direction;
  reason: string;
  /** Strength 0-1, used for tie-breaking display and confidence grading. */
  strength: number;
}

export interface Candidate {
  symbol: string;
  name: string;
  signals: EngineSignal[];
  finalSignal: Direction | "CONFLICT";
  /** Number of engines backing finalSignal, e.g. 3 for "3/5". */
  agreeCount: number;
  /** Engines that fired at all, backing or opposing. */
  totalEngines: number;
  /** Engines actually evaluated: 5 daily, 8 once the intraday stage ran. */
  enginesEvaluated: number;
  currentPrice: number;
  targetPrice: number | null;
  stopLoss: number | null;
  durationDays: number | null;
  /** Reward-to-risk of target vs stop, or null for a conflict. */
  rewardRisk: number | null;
  /**
   * True when rewardRisk is below MIN_REWARD_RISK. Marked, shown, and never
   * tracked: a trade whose own risk outruns its reward is not worth taking.
   */
  filtered: boolean;
  /** Why the suggestion was filtered, for the dashboard. */
  filterReason: string | null;
  confidence: "high" | "medium" | "low";
  lastBarDate: string;
  barsUsed: number;
  /** Intraday bar count, when the intraday stage ran for this symbol. */
  intradayBarsUsed?: number;
  intradaySessions?: number;
  /** Per-engine notes for engines that did not fire, for transparency. */
  engineDetail?: Record<string, string>;
  lastUpdated: string;
}

export const toCandles = (bars: AlpacaBar[]): Candle[] =>
  bars.map((b) => ({
    date: b.t.slice(0, 10),
    open: b.o,
    high: b.h,
    low: b.l,
    close: b.c,
    volume: b.v,
  }));

/**
 * Drop the in-progress session.
 *
 * Alpaca stamps daily bars at 04:00Z (ET midnight), so the bar whose ET date
 * equals today's ET date is the one still forming. Working on it would let a
 * signal flip intraday on partial data.
 *
 * After the close the same bar is complete and must be kept, otherwise pending
 * next-open entries cannot fill and signals stay a day stale. Callers pass
 * `includeToday=true` once the market clock says the session has closed.
 */
export function stripIncompleteSession(
  candles: Candle[],
  etDate: string,
  includeToday = false
): Candle[] {
  // Walk back while the last bar is incomplete: today (unless included) or
  // any future-dated bar.
  let end = candles.length;
  while (end > 0) {
    const date = candles[end - 1].date;
    if (includeToday ? date > etDate : date >= etDate) end--;
    else break;
  }
  return candles.slice(0, end);
}

export function sma(values: number[], period: number): number {
  if (values.length < period) return values[values.length - 1] ?? 0;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) sum += values[i];
  return sum / period;
}

export function stddev(values: number[], period: number): number {
  if (values.length < period) return 0;
  const mean = sma(values, period);
  let acc = 0;
  for (let i = values.length - period; i < values.length; i++) {
    acc += (values[i] - mean) ** 2;
  }
  return Math.sqrt(acc / period);
}

export function emaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function ema(values: number[], period: number): number {
  const series = emaSeries(values, period);
  return series[series.length - 1] ?? 0;
}

/**
 * Wilder's RSI, the textbook formulation: the first average is a simple mean
 * of the first `period` gains/losses, then smoothed with Wilder's smoothing
 * thereafter. Returns 100 for a series that never declines.
 */
export function rsi(closes: number[], period = 14): number {
  if (closes.length < period + 1) return 50;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum -= diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** True Bollinger Bands: SMA(period) +/- 2 population standard deviations of close. */
export function bollinger(
  closes: number[],
  period = 20,
  mult = 2
): { upper: number; mid: number; lower: number; width: number } {
  const mid = sma(closes, period);
  const sd = stddev(closes, period);
  const upper = mid + mult * sd;
  const lower = mid - mult * sd;
  return { upper, mid, lower, width: mid === 0 ? 0 : (upper - lower) / mid };
}

/** MACD line = EMA(fast) - EMA(slow); signal = EMA(signalPeriod) of the MACD line. */
export function macd(
  closes: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9
): { macd: number; signal: number; histogram: number; prevHistogram: number } {
  const fastSeries = emaSeries(closes, fast);
  const slowSeries = emaSeries(closes, slow);
  const macdLine: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    macdLine.push(fastSeries[i] - slowSeries[i]);
  }
  const signalSeries = emaSeries(macdLine, signalPeriod);
  const histogram = macdLine[macdLine.length - 1] - signalSeries[signalSeries.length - 1];
  const prevHistogram =
    macdLine[macdLine.length - 2] - signalSeries[signalSeries.length - 2];
  return {
    macd: macdLine[macdLine.length - 1],
    signal: signalSeries[signalSeries.length - 1],
    histogram,
    prevHistogram,
  };
}

export function atr(candles: Candle[], period = 14): number {
  if (candles.length < period + 1) return 0;
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const c = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose)
    );
    sum += tr;
  }
  return sum / period;
}

export function avgVolume(candles: Candle[], period = 20): number {
  if (candles.length === 0) return 0;
  const n = Math.min(period, candles.length);
  let sum = 0;
  for (let i = candles.length - n; i < candles.length; i++) sum += candles[i].volume;
  return sum / n;
}

/**
 * Expected hold time for a 1-10 day swing.
 *
 * Calibration: "how many typical days to travel the target". The target is the
 * same 2.5 ATR used to price the trade (see evaluate), expressed as a fraction
 * of price; a typical day is the median absolute close-to-close move over the
 * last 20 sessions. Dividing the two gives the day count. Low-volatility names
 * get a multiplier because the same percentage target takes proportionally
 * longer to print.
 *
 * The previous form divided the constant 1.5 by the (fractional) target move,
 * which is dimensionally wrong and always clamped to 10 for any normal stock.
 */
export function estimateDurationDays(candles: Candle[]): number {
  if (candles.length < 21) return 3;
  const window = candles.slice(-21);
  const closes = window.map((c) => c.close);
  const moves: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    moves.push(Math.abs(closes[i] - closes[i - 1]) / (closes[i - 1] || 1));
  }
  moves.sort((a, b) => a - b);
  const medianMove = moves[Math.floor(moves.length / 2)] || 0.015;
  const lastClose = closes[closes.length - 1] || 1;
  const atrPct = atr(candles, 14) / lastClose;
  // Fall back to the median move if ATR is unusable, so a short series cannot
  // collapse the estimate to zero.
  const targetPct = 2.5 * (atrPct > 0 ? atrPct : medianMove * 1.5);
  let days = targetPct === 0 ? 3 : Math.round(targetPct / medianMove);
  days = Math.round(days * (medianMove < 0.008 ? 1.4 : medianMove > 0.03 ? 0.7 : 1));
  return Math.min(10, Math.max(1, days));
}

/** Confidence grade from how many engines agree. */
function gradeFor(agree: number): "high" | "medium" | "low" {
  if (agree >= 4) return "high";
  if (agree === 3) return "medium";
  if (agree === 2) return "low";
  return "low";
}

export interface Context {
  candles: Candle[];
  closes: number[];
  last: Candle;
  prev: Candle;
  ema20: number;
  ema50: number;
  ema20Prev: number;
  ema50Prev: number;
  rsiNow: number;
  rsiPrev: number;
  bb: ReturnType<typeof bollinger>;
  macdNow: ReturnType<typeof macd>;
  atr: number;
  avgVol: number;
  /** Highest high / lowest low of the most recent STOP_STRUCTURE_BARS bars. */
  recentHigh: number;
  recentLow: number;
  sma20: number;
  durationDays: number;
}

/**
 * Bars used to find the structural stop level.
 *
 * A 20-bar swing extreme is a poor stop reference: after a decline the 20-bar
 * high sits far above a short entry, inflating risk until reward is a fraction
 * of it (observed 0.16x-0.85x). The immediate structure is what a stop should
 * sit beyond, so the window is deliberately short.
 */
export const STOP_STRUCTURE_BARS = 5;

export function buildContext(candles: Candle[]): Context | null {
  if (candles.length < 60) return null;
  const closes = candles.map((c) => c.close);
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2];

  const ema20Series = emaSeries(closes, 20);
  const ema50Series = emaSeries(closes, 50);

  const prevCloses = closes.slice(0, -1);
  const rsiNow = rsi(closes, 14);
  const rsiPrev = rsi(prevCloses, 14);

  const macdNow = macd(closes);
  const macdPrev = macd(prevCloses);

  const lookback = candles.slice(-STOP_STRUCTURE_BARS);
  return {
    candles,
    closes,
    last,
    prev,
    ema20: ema20Series[ema20Series.length - 1],
    ema50: ema50Series[ema50Series.length - 1],
    ema20Prev: ema20Series[ema20Series.length - 2],
    ema50Prev: ema50Series[ema50Series.length - 2],
    rsiNow,
    rsiPrev,
    bb: bollinger(closes, 20),
    macdNow: { ...macdNow, prevHistogram: macdPrev.histogram },
    atr: atr(candles, 14),
    avgVol: avgVolume(candles, 20),
    recentHigh: Math.max(...lookback.map((c) => c.high)),
    recentLow: Math.min(...lookback.map((c) => c.low)),
    sma20: sma(closes, 20),
    durationDays: estimateDurationDays(candles),
  };
}

/* ------------------------------------------------------------------ *
 * Engine 1: EMA(20/50) crossover + RSI divergence + volume confirmation
 * ------------------------------------------------------------------ */
function engineEmaRsiDivergence(ctx: Context): EngineSignal | null {
  const { last, ema20, ema50, ema20Prev, ema50Prev, rsiNow, rsiPrev, closes, avgVol } = ctx;

  // A fresh crossover: the EMAs swapped order on the most recent bar.
  const crossedUp = ema20 > ema50 && ema20Prev <= ema50Prev;
  const crossedDown = ema20 < ema50 && ema20Prev >= ema50Prev;
  if (!crossedUp && !crossedDown) return null;

  // Volume must confirm the move.
  const volRatio = avgVol > 0 ? last.volume / avgVol : 0;
  if (volRatio < 1.3) return null;

  // RSI divergence: on a bullish cross RSI should be turning up from a
  // non-overbought zone; on a bearish cross it should be rolling over.
  const rsiDelta = rsiNow - rsiPrev;
  const n = Math.min(6, closes.length);
  const recentRsi = rsi(closes.slice(-n), Math.min(14, n - 1));

  if (crossedUp && rsiDelta > 0 && rsiNow < 70) {
    return {
      engine: "EMA_RSI_DIVERGENCE",
      signal: "BUY",
      reason: `EMA20 crossed above EMA50 on ${volRatio.toFixed(1)}x volume, RSI ${rsiNow.toFixed(0)} rising from ${recentRsi.toFixed(0)}`,
      strength: Math.min(1, 0.5 + rsiDelta / 20 + (volRatio - 1) * 0.1),
    };
  }
  if (crossedDown && rsiDelta < 0 && rsiNow > 30) {
    return {
      engine: "EMA_RSI_DIVERGENCE",
      signal: "SELL",
      reason: `EMA20 crossed below EMA50 on ${volRatio.toFixed(1)}x volume, RSI ${rsiNow.toFixed(0)} falling from ${recentRsi.toFixed(0)}`,
      strength: Math.min(1, 0.5 + Math.abs(rsiDelta) / 20 + (volRatio - 1) * 0.1),
    };
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Engine 2: RSI(14) overbought / oversold reversal
 * ------------------------------------------------------------------ */
function engineRsiReversal(ctx: Context): EngineSignal | null {
  const { rsiNow, rsiPrev, last, avgVol } = ctx;
  const volRatio = avgVol > 0 ? last.volume / avgVol : 0;

  // Reversal means RSI is turning, not just extended.
  if (rsiNow < 30 && rsiNow > rsiPrev) {
    return {
      engine: "RSI_REVERSAL",
      signal: "BUY",
      reason: `RSI ${rsiNow.toFixed(1)} oversold and turning up from ${rsiPrev.toFixed(1)}, volume ${volRatio.toFixed(1)}x`,
      strength: Math.min(1, (30 - rsiNow) / 30 + 0.3),
    };
  }
  if (rsiNow > 70 && rsiNow < rsiPrev) {
    return {
      engine: "RSI_REVERSAL",
      signal: "SELL",
      reason: `RSI ${rsiNow.toFixed(1)} overbought and turning down from ${rsiPrev.toFixed(1)}, volume ${volRatio.toFixed(1)}x`,
      strength: Math.min(1, (rsiNow - 70) / 30 + 0.3),
    };
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Engine 3: Bollinger Band breakout (genuine SMA20 +/- 2 sigma)
 * ------------------------------------------------------------------ */
function engineBollinger(ctx: Context): EngineSignal | null {
  const { last, bb, avgVol } = ctx;
  const volRatio = avgVol > 0 ? last.volume / avgVol : 0;

  if (last.close > bb.upper && volRatio >= 1.2) {
    return {
      engine: "BOLLINGER_BREAKOUT",
      signal: "BUY",
      reason: `Close ${last.close.toFixed(2)} above upper band ${bb.upper.toFixed(2)} (mid ${bb.mid.toFixed(2)}), volume ${volRatio.toFixed(1)}x`,
      strength: Math.min(1, 0.55 + (last.close - bb.upper) / (bb.upper || 1) * 10),
    };
  }
  if (last.close < bb.lower && volRatio >= 1.2) {
    return {
      engine: "BOLLINGER_BREAKOUT",
      signal: "SELL",
      reason: `Close ${last.close.toFixed(2)} below lower band ${bb.lower.toFixed(2)} (mid ${bb.mid.toFixed(2)}), volume ${volRatio.toFixed(1)}x`,
      strength: Math.min(1, 0.55 + (bb.lower - last.close) / (bb.lower || 1) * 10),
    };
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Engine 4: MACD histogram cross
 * ------------------------------------------------------------------ */
function engineMacdCross(ctx: Context): EngineSignal | null {
  const { macdNow } = ctx;
  const { histogram, prevHistogram } = macdNow;

  // Genuine cross: the histogram's sign flips on this bar.
  if (histogram > 0 && prevHistogram <= 0) {
    return {
      engine: "MACD_CROSS",
      signal: "BUY",
      reason: `MACD histogram crossed above zero (${prevHistogram.toFixed(3)} -> ${histogram.toFixed(3)}), MACD ${macdNow.macd.toFixed(3)} above signal ${macdNow.signal.toFixed(3)}`,
      strength: Math.min(1, 0.55 + Math.abs(histogram) * 5),
    };
  }
  if (histogram < 0 && prevHistogram >= 0) {
    return {
      engine: "MACD_CROSS",
      signal: "SELL",
      reason: `MACD histogram crossed below zero (${prevHistogram.toFixed(3)} -> ${histogram.toFixed(3)}), MACD ${macdNow.macd.toFixed(3)} below signal ${macdNow.signal.toFixed(3)}`,
      strength: Math.min(1, 0.55 + Math.abs(histogram) * 5),
    };
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Engine 5: Volume surge + price momentum
 * ------------------------------------------------------------------ */
function engineVolumeMomentum(ctx: Context): EngineSignal | null {
  const { last, prev, sma20, avgVol, closes } = ctx;
  const volRatio = avgVol > 0 ? last.volume / avgVol : 0;
  if (volRatio < 2) return null;

  // Momentum: price and the short trend must agree with the direction.
  const rising = last.close > prev.close;
  const aboveSma = last.close > sma20;
  const slope = closes[closes.length - 1] - closes[Math.max(0, closes.length - 6)];

  if (rising && aboveSma && slope > 0) {
    return {
      engine: "VOLUME_MOMENTUM",
      signal: "BUY",
      reason: `Volume ${volRatio.toFixed(1)}x average with price rising and holding above SMA20 ${sma20.toFixed(2)}`,
      strength: Math.min(1, 0.5 + (volRatio - 2) * 0.15),
    };
  }
  if (!rising && !aboveSma && slope < 0) {
    return {
      engine: "VOLUME_MOMENTUM",
      signal: "SELL",
      reason: `Volume ${volRatio.toFixed(1)}x average with price falling and holding below SMA20 ${sma20.toFixed(2)}`,
      strength: Math.min(1, 0.5 + (volRatio - 2) * 0.15),
    };
  }
  return null;
}

export const ENGINES: Array<{
  name: string;
  run: (ctx: Context) => EngineSignal | null;
  /** true for engines fed by intraday 1Min bars rather than daily history */
  intraday?: boolean;
}> = [
  { name: "EMA_RSI_DIVERGENCE", run: engineEmaRsiDivergence },
  { name: "RSI_REVERSAL", run: engineRsiReversal },
  { name: "BOLLINGER_BREAKOUT", run: engineBollinger },
  { name: "MACD_CROSS", run: engineMacdCross },
  { name: "VOLUME_MOMENTUM", run: engineVolumeMomentum },
];

export const ENGINE_COUNT = ENGINES.length;

/** Engines evaluated on daily bars. */
export const DAILY_ENGINE_NAMES = ENGINES.map((e) => e.name);

/**
 * Intraday engine names.
 *
 * ORDER FLOW IS DELIBERATELY ABSENT. Alpaca's equity trade payload is
 * {c,i,p,s,t,x,z} with no taker/aggressor side, so cumulative volume delta
 * cannot be computed from real data. An uptick/downtick approximation would
 * misrepresent an inference as exchange-reported flow, so it is omitted.
 */
export const INTRADAY_ENGINE_NAMES = [
  "LIQUIDITY_SWEEP",
  "VOLUME_PROFILE",
  "ANCHORED_VWAP",
] as const;

export const TOTAL_ENGINE_COUNT = DAILY_ENGINE_NAMES.length + INTRADAY_ENGINE_NAMES.length;

/**
 * Run the three intraday engines over 1Min bars.
 *
 * Each engine reports its own reason, and the sweep engine explicitly states
 * that it is a price-action read rather than an order-book read, because
 * Alpaca has no equity order book.
 */
export function evaluateIntraday(minuteBars: MinuteBar[]): {
  signals: EngineSignal[];
  detail: Record<string, string>;
} {
  const signals: EngineSignal[] = [];
  const detail: Record<string, string> = {};
  if (minuteBars.length < 30) {
    detail["_coverage"] = `only ${minuteBars.length} intraday bars available`;
    return { signals, detail };
  }

  // 1. Liquidity sweep -- price-action form.
  const sweep = detectSweep(minuteBars);
  detail["LIQUIDITY_SWEEP"] = `${sweep.reason} (price-action read; Alpaca has no equity order book)`;
  if (sweep.swept && sweep.direction) {
    signals.push({
      engine: "LIQUIDITY_SWEEP",
      signal: sweep.direction,
      reason: sweep.reason,
      strength: Math.min(1, 0.5 + (sweep.volumeRatio - 1) * 0.2),
    });
  }

  // 2. Volume profile -- acceptance above/below the point of control.
  const { signal: profileSignal, profile } = volumeProfileSignal(minuteBars);
  detail["VOLUME_PROFILE"] = `POC ${profile.poc.toFixed(2)}, value area ${profile.valueAreaLow.toFixed(2)}-${profile.valueAreaHigh.toFixed(2)}, ${(profile.abovePocShare * 100).toFixed(0)}% of bars accepted above POC`;
  if (profileSignal) {
    signals.push({
      engine: "VOLUME_PROFILE",
      signal: profileSignal,
      reason: detail["VOLUME_PROFILE"],
      strength: Math.min(1, 0.5 + Math.abs(profile.abovePocShare - 0.5)),
    });
  }

  // 3. Anchored VWAP over the session.
  const vwapBars = minuteBars.slice(-60);
  const vwap = anchoredVwap(vwapBars, 0);
  const vwapDir = vwapSignal(minuteBars, 60);
  if (vwap !== null) {
    detail["ANCHORED_VWAP"] = `anchored VWAP ${vwap.toFixed(2)} over ${vwapBars.length} bars, last close ${minuteBars[minuteBars.length - 1].c.toFixed(2)}`;
  }
  if (vwapDir) {
    signals.push({
      engine: "ANCHORED_VWAP",
      signal: vwapDir,
      reason: detail["ANCHORED_VWAP"],
      strength: 0.55,
    });
  }

  detail["_coverage"] = `${minuteBars.length} intraday bars across ${new Set(minuteBars.map((b) => b.session)).size} session(s)`;
  return { signals, detail };
}

/**
 * Price a target, stop and horizon for a direction from daily context.
 *
 * Kept separate from `evaluate` so the intraday merge can re-price a candidate
 * when the wider vote flips its side, using the same daily close and geometry.
 */
function levelsFor(
  ctx: Context,
  winner: Direction,
  lv: LevelParams
): { targetPrice: number | null; stopLoss: number | null; durationDays: number | null } {
  const price = ctx.last.close;

  // `unit` is the per-share volatility step. ATR drives it, with a 0.5% floor
  // so a dead-flat name still gets a tradable range, and a 10% ceiling so a
  // single bad or split-distorted bar cannot manufacture an absurd target.
  const unit = Math.min(Math.max(ctx.atr, price * 0.005), price * 0.1);
  const targetDist = lv.targetAtr * unit;

  // The stop sits just beyond the immediate structure plus a volatility
  // buffer. Using the recent (short) swing rather than a 20-bar extreme is
  // what keeps a short's risk from ballooning after a decline.
  const buffer = 0.25 * ctx.atr;
  const structuralDist =
    winner === "BUY"
      ? price - (ctx.recentLow - buffer)
      : ctx.recentHigh + buffer - price;

  // Never risk less than the volatility step (noise would stop it out) nor
  // more than the target (which would push reward/risk below the floor).
  const minRisk = lv.minRiskAtr * unit;
  const maxRisk = targetDist / lv.minRewardRisk;
  const stopDist = Math.min(Math.max(structuralDist, minRisk), maxRisk);

  let targetPrice = winner === "BUY" ? price + targetDist : price - targetDist;
  const stopLoss = winner === "BUY" ? price - stopDist : price + stopDist;
  // A short's target cannot go below zero.
  if (winner === "SELL") targetPrice = Math.max(targetPrice, 0.01);

  return { targetPrice, stopLoss, durationDays: ctx.durationDays };
}

/**
 * Run all five engines and reduce to a verdict.
 *
 * Each engine's vote is weighted (equal by default). The side with the greater
 * total weight wins; an exact tie between positive weights is a CONFLICT: no
 * target, no stop, and explicitly not tradable. A weight of 0 removes an
 * engine's influence without removing its signal from the record, which is what
 * lets the backtester prune engines that do not pay.
 */
export function evaluate(
  symbol: string,
  name: string,
  candles: Candle[],
  weights?: Record<string, number>,
  levels?: Partial<LevelParams>
): Candidate | null {
  const lv: LevelParams = { ...DEFAULT_LEVELS, ...levels };
  const ctx = buildContext(candles);
  if (!ctx) return null;

  const signals: EngineSignal[] = [];
  for (const engine of ENGINES) {
    const signal = engine.run(ctx);
    if (signal) signals.push(signal);
  }
  if (signals.length === 0) return null;

  const weightOf = (engine: string): number => weights?.[engine] ?? 1;
  const buy = signals.filter((s) => s.signal === "BUY");
  const sell = signals.filter((s) => s.signal === "SELL");
  const buyWeight = buy.reduce((sum, s) => sum + weightOf(s.engine), 0);
  const sellWeight = sell.reduce((sum, s) => sum + weightOf(s.engine), 0);
  const price = ctx.last.close;

  // Every firing engine weighted to zero carries no direction at all.
  if (weights && buyWeight === 0 && sellWeight === 0) return null;

  const isConflict = buyWeight === sellWeight && buyWeight > 0;
  const winner: Direction | null = isConflict
    ? null
    : buyWeight > sellWeight
      ? "BUY"
      : "SELL";
  const backing = winner === "BUY" ? buy : winner === "SELL" ? sell : [];

  const { targetPrice, stopLoss, durationDays } =
    winner && backing.length > 0
      ? levelsFor(ctx, winner, lv)
      : { targetPrice: null, stopLoss: null, durationDays: null };

  const rawRewardRisk = rewardRiskRatio(price, targetPrice, stopLoss);
  const rewardRisk = rawRewardRisk === null ? null : round2(rawRewardRisk);
  // Compare the rounded figure so the decision matches the number the UI shows.
  const filtered = !isConflict && rewardRisk !== null && rewardRisk < lv.minRewardRisk;

  return {
    symbol,
    name,
    signals,
    finalSignal: isConflict ? "CONFLICT" : (winner as Direction),
    agreeCount: isConflict ? buy.length : backing.length,
    totalEngines: signals.length,
    enginesEvaluated: ENGINES.length,
    currentPrice: round2(price),
    targetPrice: targetPrice === null ? null : round2(targetPrice),
    stopLoss: stopLoss === null ? null : round2(stopLoss),
    durationDays,
    rewardRisk,
    filtered,
    filterReason: filtered
      ? `reward/risk ${(rewardRisk as number).toFixed(2)}x is below the ${lv.minRewardRisk.toFixed(2)}x floor`
      : null,
    confidence: isConflict ? "low" : gradeFor(backing.length),
    lastBarDate: ctx.last.date,
    barsUsed: candles.length,
    lastUpdated: new Date().toISOString(),
  };
}

export const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Minimum reward-to-risk a suggestion must clear to be tracked.
 *
 * A target is set at ~2.5 ATR and the stop at ~1.5 ATR, so the nominal ratio is
 * 1.67x. But the stop is then pushed beyond the recent swing for structural
 * safety, and on SELLs a swing high that sits well above entry widens risk
 * until reward is only a fraction of it (observed 0.30x-0.73x). Such a trade is
 * a loss waiting to happen, so anything under this multiple is marked filtered
 * and never opened.
 */
export const MIN_REWARD_RISK = 1;

/** Reward-to-risk of a target against a stop, direction-agnostic. */
export function rewardRiskRatio(
  entry: number,
  target: number | null,
  stop: number | null
): number | null {
  if (target === null || stop === null) return null;
  const risk = Math.abs(entry - stop);
  if (risk === 0) return null;
  return Math.abs(target - entry) / risk;
}

/**
 * Merge an intraday stage onto an existing candidate and re-vote.
 *
 * The daily levels normally stay put, so the intraday stage can only change
 * HOW MANY engines agree -- not how the trade is priced. If the wider vote
 * flips the side, though, the old target and stop were derived for the opposite
 * direction and would be impossible (a BUY target below entry, say). In that
 * case the levels are re-priced from the same daily context; without those
 * bars the candidate is marked filtered rather than traded with bad geometry.
 * Conflicts found by the merge are marked as such, which is what makes the
 * wider vote meaningful.
 */
export function mergeIntraday(
  candidate: Candidate,
  intradaySignals: EngineSignal[],
  detail: Record<string, string>,
  minuteBars: MinuteBar[],
  candles?: Candle[],
  levels?: Partial<LevelParams>
): Candidate {
  const signals = [...candidate.signals, ...intradaySignals];
  const buy = signals.filter((s) => s.signal === "BUY");
  const sell = signals.filter((s) => s.signal === "SELL");

  const isConflict = buy.length === sell.length && buy.length > 0;
  const winner = isConflict ? null : buy.length > sell.length ? "BUY" : "SELL";
  const backing = winner === "BUY" ? buy : winner === "SELL" ? sell : [];

  // A conflict has no direction to price. Otherwise the daily levels are valid
  // only while the merged verdict points the same way as the daily one.
  const flipped = !isConflict && winner !== null && winner !== candidate.finalSignal;
  let targetPrice = isConflict ? null : candidate.targetPrice;
  let stopLoss = isConflict ? null : candidate.stopLoss;
  let durationDays = isConflict ? null : candidate.durationDays;
  let rewardRisk = isConflict ? null : candidate.rewardRisk;
  let filtered = isConflict ? false : candidate.filtered;
  let filterReason = isConflict ? null : candidate.filterReason;

  if (flipped && winner) {
    const ctx = candles ? buildContext(candles) : null;
    if (ctx) {
      const lv: LevelParams = { ...DEFAULT_LEVELS, ...levels };
      const priced = levelsFor(ctx, winner, lv);
      targetPrice = priced.targetPrice === null ? null : round2(priced.targetPrice);
      stopLoss = priced.stopLoss === null ? null : round2(priced.stopLoss);
      durationDays = priced.durationDays;
      const rawRewardRisk = rewardRiskRatio(ctx.last.close, targetPrice, stopLoss);
      rewardRisk = rawRewardRisk === null ? null : round2(rawRewardRisk);
      filtered = rewardRisk !== null && rewardRisk < lv.minRewardRisk;
      filterReason = filtered
        ? `reward/risk ${(rewardRisk as number).toFixed(2)}x is below the ${lv.minRewardRisk.toFixed(2)}x floor`
        : null;
    } else {
      // Without the daily bars there is no honest way to price the new side.
      // Null levels keep it out of the ledger instead of recreating the bug.
      targetPrice = null;
      stopLoss = null;
      durationDays = null;
      rewardRisk = null;
      filtered = true;
      filterReason = "intraday vote flipped direction with no daily bars to re-price levels";
    }
  }

  return {
    ...candidate,
    signals,
    finalSignal: isConflict ? "CONFLICT" : (winner as Direction),
    agreeCount: isConflict ? buy.length : backing.length,
    totalEngines: signals.length,
    // The intraday engines only count as "evaluated" when bars were supplied,
    // matching the candidate table's denominator.
    enginesEvaluated:
      candidate.enginesEvaluated +
      (minuteBars.length > 0 ? INTRADAY_ENGINE_NAMES.length : 0),
    targetPrice,
    stopLoss,
    durationDays,
    rewardRisk,
    filtered,
    filterReason,
    confidence: isConflict ? "low" : gradeFor(backing.length),
    intradayBarsUsed: minuteBars.length,
    intradaySessions: new Set(minuteBars.map((b) => b.session)).size,
    engineDetail: { ...(candidate.engineDetail || {}), ...detail },
    lastUpdated: new Date().toISOString(),
  };
}
