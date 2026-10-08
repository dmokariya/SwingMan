/**
 * Market regime read.
 *
 * Two independent, cheap breadth/trend measures, both computed from data the
 * scan already holds:
 *
 *  - whether the benchmark (SPY) is above its 200-session moving average, and
 *  - the share of scanned symbols trading above their own 50-session average.
 *
 * These are shown on the dashboard and, optionally, used as a gate. The gate is
 * OFF by default: the backtest showed it roughly halves trade count without
 * turning a negative expectancy positive, so it is available but not presumed
 * to help.
 */
import { sma, type Candle } from "./signals.js";

export interface MarketRegime {
  benchmark: string;
  close: number | null;
  sma200: number | null;
  /** null when there is not enough benchmark history to judge. */
  riskOn: boolean | null;
  breadthAbove: number;
  breadthTotal: number;
  /** Percent of symbols closing above their own 50-session average. */
  breadthPct: number;
}

export function computeRegime(
  benchmark: Candle[],
  symbolCandles: Candle[][],
  benchmarkSymbol = "SPY"
): MarketRegime {
  const closes = benchmark.map((c) => c.close);
  const close = closes.length ? closes[closes.length - 1] : null;
  const sma200 = closes.length >= 200 ? sma(closes, 200) : null;
  const riskOn = close === null || sma200 === null ? null : close > sma200;

  let above = 0;
  let total = 0;
  for (const candles of symbolCandles) {
    if (candles.length < 50) continue;
    const cs = candles.map((c) => c.close);
    total++;
    if (cs[cs.length - 1] > sma(cs, 50)) above++;
  }

  return {
    benchmark: benchmarkSymbol,
    close,
    sma200,
    riskOn,
    breadthAbove: above,
    breadthTotal: total,
    breadthPct: total ? (above / total) * 100 : 0,
  };
}

/**
 * Should this direction be vetoed by the regime gate? Longs are refused when
 * the benchmark is below its 200-DMA, shorts when it is above. Unknown regime
 * (no SPY history) never vetoes, so a data hiccup cannot silently blank the scan.
 */
export function regimeVeto(direction: "BUY" | "SELL", regime: MarketRegime): boolean {
  if (regime.riskOn === null) return false;
  return direction === "BUY" ? !regime.riskOn : regime.riskOn;
}
