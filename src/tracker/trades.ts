/**
 * Trade tracking.
 *
 * The app's real job is judging itself over time, so every non-conflict signal
 * becomes a tracked trade and is re-priced against the latest available price
 * until it resolves.
 *
 * Two rules matter most:
 *
 *  1. A ticker that keeps firing stays ONE position. Re-logging the same
 *     ticker+direction while an unresolved trade exists would turn a single
 *     idea into dozens of duplicate rows and inflate every aggregate.
 *
 *  2. P&L is direction-aware. Positive means the SUGGESTION was right:
 *       BUY  -> (now - entry) / entry
 *       SELL -> (entry - now) / entry
 *     This is unit-tested in signals.test.ts.
 */
import { readJson, writeJson } from "../store.js";
import type { Candidate, Direction } from "../engine/signals.js";
import { round2 } from "../engine/signals.js";
import { utcToEtDate } from "../engine/calendar.js";

export type TradeStatus = "open" | "target_hit" | "stop_hit" | "expired";

export interface TrackedTrade {
  id: string;
  symbol: string;
  name: string;
  direction: Direction;
  entryPrice: number;
  targetPrice: number;
  stopLoss: number;
  expectedDays: number;
  /** Engines that backed the entry decision, e.g. 3 for "3/5". */
  agreeCount: number;
  /** Engines that fired at all, backing or opposing. */
  totalEngines: number;
  /** Engines actually evaluated when the trade opened (5, or 8 with intraday). */
  enginesEvaluated: number;
  engines: string[];
  openedAt: string;
  /** ET date of the session that produced the signal. */
  entryDate: string;
  lastPrice: number;
  lastPricedAt: string | null;
  /** Spread of the quote last used to mark this trade, as a percentage. */
  lastSpreadPct: number | null;
  pnlPct: number;
  status: TradeStatus;
  resolvedAt: string | null;
  resolvePrice: number | null;
  /** Trading days elapsed, counted from the entry session. */
  daysOpen: number;
  /** ET date of the most recent priced session. */
  lastSessionDate: string | null;
  scanId: string;
}

const TRADES_FILE = "trades.json";
const SCANS_FILE = "scans.json";

/**
 * Widest bid/ask spread we will mark a trade against. Beyond this the
 * midpoint is not a meaningful price, and quoting one would put noise into
 * the P&L the app uses to judge itself.
 */
export const MAX_ACCEPTABLE_SPREAD_PCT = 5;

export interface ScanRecord {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  trigger: string;
  status: "running" | "complete" | "failed";
  symbolsRequested: number;
  symbolsScanned: number;
  symbolsFailed: number;
  candidateCount: number;
  conflictCount: number;
  /** Candidates marked filtered for reward/risk below the floor. */
  filteredCount: number;
  tradesOpened: number;
  durationMs: number | null;
  feed: string;
  /** null when the market clock could not be reached. */
  marketOpen: boolean | null;
  errors: string[];
  message?: string;
}

export function pnlFor(direction: Direction, entry: number, now: number): number {
  if (entry === 0) return 0;
  const raw = direction === "BUY" ? (now - entry) / entry : (entry - now) / entry;
  return round2(raw * 100);
}

/**
 * ET dates the exchange is closed on an otherwise-ordinary weekday. Populated
 * from Alpaca's calendar at scan time: the local weekday count alone
 * overcounts holiday weeks and would expire trades a session early.
 */
let marketHolidays = new Set<string>();

export function setMarketHolidays(dates: Iterable<string>): void {
  marketHolidays = new Set(dates);
}

/** Sessions between two ET dates, counting both endpoints. */
export function sessionsBetween(from: string, to: string): number {
  if (!from || !to) return 0;
  const a = new Date(`${from}T00:00:00Z`).getTime();
  const b = new Date(`${to}T00:00:00Z`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return 0;
  const days = Math.round((b - a) / 86400000) + 1;
  // Count weekdays that are not exchange holidays in the inclusive window.
  let sessions = 0;
  for (let i = 0; i < days; i++) {
    const day = new Date(a + i * 86400000);
    const dow = day.getUTCDay();
    if (dow !== 0 && dow !== 6 && !marketHolidays.has(day.toISOString().slice(0, 10))) sessions++;
  }
  return sessions;
}

let trades: TrackedTrade[] = readJson<TrackedTrade[]>(TRADES_FILE, []);
let scans: ScanRecord[] = readJson<ScanRecord[]>(SCANS_FILE, []);

export function getTrades(): TrackedTrade[] {
  return trades;
}

export function getScans(): ScanRecord[] {
  return scans;
}

export function getOpenTrades(): TrackedTrade[] {
  return trades.filter((t) => t.status === "open");
}

/** The dedupe key: one unresolved position per ticker per direction. */
function findOpen(symbol: string, direction: Direction): TrackedTrade | undefined {
  return trades.find((t) => t.symbol === symbol && t.direction === direction && t.status === "open");
}

/**
 * Log a candidate as a tracked trade.
 *
 * CONFLICT candidates are never tracked: with no single agreed direction there
 * is nothing to follow, so they are recorded as skipped rather than opened.
 * Filtered candidates (reward/risk below MIN_REWARD_RISK) are skipped too, so
 * the ledger never fills with trades the screen already rejected.
 */
export function openTradesForCandidates(
  candidates: Candidate[],
  scanId: string,
  sessionDate: string
): {
  opened: TrackedTrade[];
  skippedDuplicate: number;
  skippedConflict: number;
  skippedFiltered: number;
} {
  const opened: TrackedTrade[] = [];
  let skippedDuplicate = 0;
  let skippedConflict = 0;
  let skippedFiltered = 0;

  for (const c of candidates) {
    if (c.finalSignal === "CONFLICT") {
      skippedConflict++;
      continue;
    }
    if (c.filtered) {
      skippedFiltered++;
      continue;
    }
    // A ticker firing on every scan must stay one position, not pile up.
    if (findOpen(c.symbol, c.finalSignal)) {
      skippedDuplicate++;
      continue;
    }
    // One open position per ticker, regardless of direction. An opposing idea
    // on a name already in the book is a reversal, not a second entry.
    const anyOpen = trades.find((t) => t.symbol === c.symbol && t.status === "open");
    if (anyOpen) {
      skippedDuplicate++;
      continue;
    }

    const trade: TrackedTrade = {
      id: `${c.symbol}-${c.finalSignal}-${Date.now().toString(36)}`,
      symbol: c.symbol,
      name: c.name,
      direction: c.finalSignal,
      entryPrice: c.currentPrice,
      targetPrice: c.targetPrice as number,
      stopLoss: c.stopLoss as number,
      expectedDays: c.durationDays as number,
      agreeCount: c.agreeCount,
      totalEngines: c.totalEngines,
      enginesEvaluated: c.enginesEvaluated,
      engines: c.signals.filter((s) => s.signal === c.finalSignal).map((s) => s.engine),
      openedAt: new Date().toISOString(),
      entryDate: sessionDate,
      lastPrice: c.currentPrice,
      lastPricedAt: new Date().toISOString(),
      lastSpreadPct: null,
      pnlPct: 0,
      status: "open",
      resolvedAt: null,
      resolvePrice: null,
      daysOpen: 0,
      lastSessionDate: sessionDate,
      scanId,
    };
    trades.push(trade);
    opened.push(trade);
  }

  if (opened.length) writeJson(TRADES_FILE, trades);
  return { opened, skippedDuplicate, skippedConflict, skippedFiltered };
}

/**
 * Re-price every open trade against the latest price for its symbol and
 * resolve any that have hit their target or stop.
 *
 * `prices` may be partial: trades whose symbol is missing keep their last
 * known price and are reported as unpriced rather than being marked expired
 * on stale data.
 */
export function repriceTrades(
  prices: Map<string, { price: number; ts: string; spreadPct: number }>,
  sessionDate: string
): { updated: number; resolved: number; unpriced: string[] } {
  let updated = 0;
  let resolved = 0;
  const unpriced: string[] = [];

  for (const trade of trades) {
    if (trade.status !== "open") continue;
    const quote = prices.get(trade.symbol);
    if (!quote) {
      unpriced.push(trade.symbol);
      continue;
    }

    // Reject quotes with an unusable spread. Outside regular hours the
    // pre-market book is paper-thin: a live ALLE quote was bid 147.51 / ask
    // 248.60, a 40% spread whose midpoint (198) implies a +27% move that never
    // happened. A P&L figure the tracker would then judge itself on is worse
    // than no figure at all, so the trade is left unpriced instead.
    if (quote.spreadPct > MAX_ACCEPTABLE_SPREAD_PCT) {
      trade.lastSpreadPct = round2(quote.spreadPct);
      unpriced.push(trade.symbol);
      continue;
    }
    trade.lastSpreadPct = round2(quote.spreadPct);

    // Quote dates are compared in ET, the same timezone the entry date is
    // recorded in. Alpaca returns UTC timestamps, so slicing them directly
    // would read every evening quote as the previous session.
    const quoteDay = utcToEtDate(quote.ts);
    if (quoteDay < trade.entryDate) {
      unpriced.push(trade.symbol);
      continue;
    }

    const price = quote.price;
    trade.lastPrice = price;
    trade.lastPricedAt = quote.ts;
    trade.lastSessionDate = sessionDate;
    trade.daysOpen = sessionsBetween(trade.entryDate, sessionDate);
    trade.pnlPct = pnlFor(trade.direction, trade.entryPrice, price);
    updated++;

    // A signal entered on the current session cannot be judged by that same
    // session's quote; the target/stop levels were derived from the prior
    // close. Mark it to market for display but leave the verdict open.
    if (quoteDay <= trade.entryDate) {
      continue;
    }

    const hitTarget =
      trade.direction === "BUY" ? price >= trade.targetPrice : price <= trade.targetPrice;
    const hitStop =
      trade.direction === "BUY" ? price <= trade.stopLoss : price >= trade.stopLoss;

    if (hitTarget || hitStop) {
      trade.status = hitTarget ? "target_hit" : "stop_hit";
      trade.resolvePrice = price;
      trade.resolvedAt = new Date().toISOString();
      resolved++;
    } else if (trade.daysOpen > trade.expectedDays) {
      // The expected horizon elapsed without reaching either bound.
      trade.status = "expired";
      trade.resolvePrice = price;
      trade.resolvedAt = new Date().toISOString();
      resolved++;
    }
  }

  if (updated) writeJson(TRADES_FILE, trades);
  return { updated, resolved, unpriced };
}

export interface TrackerSummary {
  open: number;
  targetHits: number;
  stopHits: number;
  expired: number;
  resolved: number;
  winRate: number | null;
  avgPnl: number | null;
  avgWinPnl: number | null;
  avgLossPnl: number | null;
}

export function summarize(): TrackerSummary {
  const open = trades.filter((t) => t.status === "open");
  const targetHits = trades.filter((t) => t.status === "target_hit");
  const stopHits = trades.filter((t) => t.status === "stop_hit");
  const expired = trades.filter((t) => t.status === "expired");
  const resolved = [...targetHits, ...stopHits, ...expired];

  const mean = (xs: number[]) =>
    xs.length ? round2(xs.reduce((a, b) => a + b, 0) / xs.length) : null;

  return {
    open: open.length,
    targetHits: targetHits.length,
    stopHits: stopHits.length,
    expired: expired.length,
    resolved: resolved.length,
    // A win is any resolved trade that ended profitable, which includes an
    // expired trade that still closed in the money.
    winRate: resolved.length
      ? round2((resolved.filter((t) => t.pnlPct > 0).length / resolved.length) * 100)
      : null,
    avgPnl: mean(resolved.map((t) => t.pnlPct)),
    avgWinPnl: mean(resolved.filter((t) => t.pnlPct > 0).map((t) => t.pnlPct)),
    avgLossPnl: mean(resolved.filter((t) => t.pnlPct <= 0).map((t) => t.pnlPct)),
  };
}

export interface EngineScore {
  engine: string;
  trades: number;
  wins: number;
  winRate: number | null;
  avgPnl: number | null;
  /** Mean P&L divided by initial risk, i.e. average R. */
  avgR: number | null;
}

/**
 * Per-engine scorecard over RESOLVED live trades. A trade counts toward every
 * engine that backed it, so engine rows overlap. Empty until trades resolve,
 * which is exactly why the backtester exists.
 */
export function engineScorecard(): EngineScore[] {
  const resolved = trades.filter((t) => t.status !== "open");
  const groups = new Map<string, TrackedTrade[]>();
  for (const t of resolved) {
    for (const engine of t.engines) {
      const bucket = groups.get(engine);
      if (bucket) bucket.push(t);
      else groups.set(engine, [t]);
    }
  }
  const mean = (xs: number[]) => (xs.length ? round2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  return [...groups.entries()]
    .map(([engine, group]) => {
      const wins = group.filter((t) => t.pnlPct > 0).length;
      const rMultiples = group.map((t) => {
        const riskPct = t.entryPrice ? (Math.abs(t.entryPrice - t.stopLoss) / t.entryPrice) * 100 : 0;
        return riskPct > 0 ? t.pnlPct / riskPct : 0;
      });
      return {
        engine,
        trades: group.length,
        wins,
        winRate: round2((wins / group.length) * 100),
        avgPnl: mean(group.map((t) => t.pnlPct)),
        avgR: mean(rMultiples),
      };
    })
    .sort((a, b) => (b.avgR ?? -Infinity) - (a.avgR ?? -Infinity));
}

export function saveScan(record: ScanRecord): void {
  scans = [record, ...scans.filter((s) => s.id !== record.id)].slice(0, 50);
  writeJson(SCANS_FILE, scans);
}

/**
 * Mark scans left "running" as interrupted.
 *
 * A SIGKILL or crash mid-scan leaves a record claiming to still be running,
 * which the UI then shows forever. Anything with no finishedAt predates this
 * process and cannot still be in flight.
 */
export function reconcileScans(): void {
  let changed = false;
  for (const s of scans) {
    if (s.status === "running" && !s.finishedAt) {
      s.status = "failed";
      s.message = "Interrupted: the service stopped before this scan finished.";
      s.finishedAt = new Date().toISOString();
      s.durationMs = null;
      changed = true;
    }
  }
  if (changed) {
    writeJson(SCANS_FILE, scans);
    console.log(`[tracker] reconciled ${scans.filter((s) => s.status === "failed" && /Interrupted/.test(s.message || "")).length} interrupted scan(s)`);
  }
}

export function updateScan(id: string, patch: Partial<ScanRecord>): ScanRecord | null {
  const found = scans.find((s) => s.id === id);
  if (!found) return null;
  Object.assign(found, patch);
  writeJson(SCANS_FILE, scans);
  return found;
}

export function resetTrades(): void {
  trades = [];
  writeJson(TRADES_FILE, trades);
}
