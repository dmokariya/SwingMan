/**
 * A plain-language read of the current state.
 *
 * The dashboard is a wall of tables; this turns the same data into what a
 * person actually wants first: what the last scan did, what the market backdrop
 * is, how the book is doing, and what to expect next. It is generated
 * server-side from live state, so it can never drift from the numbers.
 */
import type { Candidate } from "../engine/signals.js";
import type { MarketRegime } from "../engine/regime.js";
import type { EngineScore, TrackerSummary, TrackedTrade } from "../tracker/trades.js";
import type { LivePerformance } from "../tracker/performance.js";

export interface NarrativeInput {
  nowISO: string;
  etDate: string;
  marketOpen: boolean | null;
  scan: {
    generatedAt: string | null;
    feed: string | null;
    symbolsScanned: number;
    symbolsRequested: number;
    symbolsFailed: number;
    candidateCount: number;
    conflictCount: number;
    filteredCount: number;
    durationMs: number | null;
    lastBarDate: string | null;
  } | null;
  candidates: Candidate[];
  regime: MarketRegime | null;
  summary: TrackerSummary;
  trades: TrackedTrade[];
  scorecard: EngineScore[];
  performance: LivePerformance | null;
}

export interface Narrative {
  generatedAt: string;
  headline: string;
  paragraphs: string[];
  expectations: string[];
}

const pct = (n: number | null): string =>
  n === null ? "unknown" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;

export function buildNarrative(input: NarrativeInput): Narrative {
  const { scan, regime, summary, trades, scorecard } = input;
  const paragraphs: string[] = [];
  const expectations: string[] = [];

  /* ---- what happened ---- */
  let headline = "No scan has run yet.";
  if (scan) {
    const tradable = scan.candidateCount - scan.conflictCount - scan.filteredCount;
    const when = scan.generatedAt ? new Date(scan.generatedAt) : null;
    const now = new Date(input.nowISO).getTime();
    const ago =
      when && Number.isFinite(now)
        ? Math.max(0, Math.round((now - when.getTime()) / 60000))
        : null;
    headline =
      `${scan.candidateCount} candidates (${tradable} tradable, ` +
      `${scan.filteredCount} filtered, ${scan.conflictCount} conflicts)`;
    paragraphs.push(
      `The last scan finished ${ago === null ? "recently" : ago <= 1 ? "just now" : `${ago} minutes ago`}` +
        `${scan.feed ? ` on the ${scan.feed.toUpperCase()} feed` : ""}, covering ` +
        `${scan.symbolsScanned}/${scan.symbolsRequested} symbols` +
        `${scan.symbolsFailed ? ` (${scan.symbolsFailed} failed)` : ""}` +
        `${scan.durationMs !== null ? ` in ${(scan.durationMs / 1000).toFixed(1)}s` : ""}. ` +
        `It surfaced ${scan.candidateCount} candidates: ${tradable} tradable, ` +
        `${scan.filteredCount} filtered for reward/risk, and ${scan.conflictCount} conflicts ` +
        `(an exact BUY/SELL tie, never tracked).` +
        `${scan.lastBarDate ? ` Prices are as of the ${scan.lastBarDate} close.` : ""}`
    );
  }

  /* ---- market backdrop ---- */
  if (regime) {
    const trend =
      regime.riskOn === null
        ? "The benchmark trend is unknown (not enough SPY history)."
        : regime.riskOn
          ? `${regime.benchmark} is above its 200-day average (risk-on).`
          : `${regime.benchmark} is below its 200-day average (risk-off).`;
    const breadth = regime.breadthTotal
      ? ` Breadth is ${regime.breadthPct.toFixed(0)}% — ${regime.breadthAbove} of ${regime.breadthTotal} names are above their own 50-day average.`
      : "";
    const interpretation = regime.breadthPct < 40
      ? " Narrow breadth means a handful of names are holding the index up; the average stock is weaker than the headline suggests."
      : regime.breadthPct > 70
        ? " Broad participation supports trend-following longs."
        : "";
    paragraphs.push(trend + breadth + interpretation);
  }

  /* ---- the book ---- */
  const open = trades.filter((t) => t.status === "open");
  const openBuys = open.filter((t) => t.direction === "BUY").length;
  const openPnl = open.length
    ? open.reduce((s, t) => s + (t.netPnlPct ?? t.pnlPct), 0) / open.length
    : 0;
  if (open.length) {
    paragraphs.push(
      `${open.length} positions are open (${openBuys} long, ${open.length - openBuys} short) ` +
        `with an average unrealised net P&L of ${pct(openPnl)}.`
    );
  } else {
    paragraphs.push("No trades are currently open.");
  }

  if (summary.resolved) {
    paragraphs.push(
      `${summary.resolved} trades have resolved: ${summary.targetHits} targets, ` +
        `${summary.stopHits} stops, ${summary.expired} expired — a win rate of ` +
        `${summary.winRate ?? 0}% and average net P&L of ${pct(summary.avgPnl)}. ` +
        `That sample is small; treat it as a hint, not proof.`
    );
  } else {
    paragraphs.push("No trades have resolved yet, so there is nothing to grade the signals against.");
  }

  if (input.performance) {
    const p = input.performance;
    const benchmark =
      p.benchmarkReturnPct === null
        ? "SPY comparison unavailable"
        : `SPY ${pct(p.benchmarkReturnPct)} over ${p.from}..${p.to} (${pct(p.excessReturnPct)})`;
    paragraphs.push(
      `Closed live trades (${p.closedTrades}) produced a simulated ${pct(p.totalReturnPct)} ` +
        `portfolio return, ${benchmark}. This is a ${p.riskPerTradePct}%-risk, ` +
        `max-${p.maxConcurrentPositions}-position simulation of resolved trades; ` +
        `open positions are excluded and it is not your actual account.`
    );
  }

  /* ---- expectations ---- */
  if (regime && regime.riskOn === false) {
    expectations.push(
      "Risk-off backdrop: new long signals are less likely to follow through until the benchmark reclaims its 200-day average."
    );
  }
  if (regime && regime.breadthPct > 0 && regime.breadthPct < 40) {
    expectations.push(
      "Breadth is narrow, so expect uneven follow-through and favour the strongest names over the broad list."
    );
  }
  if (open.length) {
    const avgHold = Math.round(open.reduce((s, t) => s + t.expectedDays, 0) / open.length);
    expectations.push(
      `Most open positions are sized for a ~${avgHold}-session hold; expect them to resolve at target, stop, or horizon within that window.`
    );
  }
  const best = scorecard.find((s) => s.trades >= 3 && (s.avgR ?? 0) > 0);
  if (best) {
    expectations.push(
      `${best.engine} has the strongest resolved record so far (${best.trades} trades, ${best.winRate}% win, ${best.avgR?.toFixed(2)}R).`
    );
  }
  expectations.push(
    "The 3-year replay found no durable edge over the index: aggregate net expectancy was negative, and even the long-only walk-forward result trailed SPY. Treat the live record as the only evidence about this strategy."
  );
  if (
    input.performance &&
    input.performance.excessReturnPct !== null &&
    input.performance.excessReturnPct <= 0
  ) {
    expectations.push(
      "The closed live book is behind SPY over the same window; do not treat the scanner as a substitute for the index."
    );
  }
  expectations.push("A fresh scan runs automatically every 4 hours; prices are refreshed on each scan.");

  return {
    generatedAt: input.nowISO,
    headline,
    paragraphs,
    expectations,
  };
}
