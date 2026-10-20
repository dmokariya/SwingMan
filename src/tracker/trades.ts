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

/**
 * How the entry price was established.
 *
 * `signal_close` is provisional: the signal was computed from a completed
 * close, so that close is not an executable fill. It is replaced with the next
 * session's open as soon as that bar is available. `legacy` marks trades
 * written before this distinction existed; they are never retroactively
 * re-priced.
 */
export type EntryBasis = "signal_close" | "next_open" | "legacy";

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
  /** Signal grade at entry. Absent on trades written before this field existed. */
  confidence?: Candidate["confidence"];
  openedAt: string;
  /** ET date of the session that produced the signal. */
  signalDate: string;
  /** ET date the position was actually entered (next open once filled). */
  entryDate: string;
  entryBasis: EntryBasis;
  lastPrice: number;
  lastPricedAt: string | null;
  /** Spread of the quote last used to mark this trade, as a percentage. */
  lastSpreadPct: number | null;
  /** Gross P&L before trading costs, in percent. */
  pnlPct: number;
  /** P&L after commission/regulatory cost and two-sided slippage, in percent. */
  netPnlPct: number;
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
const TRADES_ARCHIVE_FILE = "trades-archive.json";
const SCANS_FILE = "scans.json";

/**
 * Resolved trades kept in the hot ledger. Older rows move to
 * trades-archive.json so trades.json stays small, while summary and the
 * engine scorecard still read the full lifetime record.
 */
const MAX_RETAINED_RESOLVED = Math.max(
  100,
  Number(process.env.SWINGMAN_MAX_TRADES || 5000) || 5000
);

/**
 * Widest bid/ask spread we will mark a trade against. Beyond this the
 * midpoint is not a meaningful price, and quoting one would put noise into
 * the P&L the app uses to judge itself.
 */
export const MAX_ACCEPTABLE_SPREAD_PCT = 5;

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Costs charged by the live tracker so its P&L is comparable to the backtest.
 *
 * Alpaca is commission-free, but regulatory fees pass through and fills cross
 * the spread. The backtest uses 5bps round-trip + 5bps/side slippage; the live
 * default matches it. Taxes are deliberately excluded: they are personal,
 * jurisdiction-specific, and an after-tax concern rather than a trading cost.
 */
export const COST_BPS = envNumber("SWINGMAN_COST_BPS", 5);
export const SLIPPAGE_BPS = envNumber("SWINGMAN_SLIPPAGE_BPS", 5);
export const ROUND_TRIP_COST_PCT = round2((COST_BPS + 2 * SLIPPAGE_BPS) / 100);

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

/** Gross P&L minus the modeled round-trip cost, in percent. */
export function netPnlFor(direction: Direction, entry: number, now: number): number {
  if (entry === 0) return 0;
  const raw = direction === "BUY" ? (now - entry) / entry : (entry - now) / entry;
  return round2(raw * 100 - ROUND_TRIP_COST_PCT);
}

function netOf(t: TrackedTrade): number {
  return t.netPnlPct ?? round2(t.pnlPct - ROUND_TRIP_COST_PCT);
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

function normalizeTrade(t: TrackedTrade): TrackedTrade {
  const legacy = t as TrackedTrade & {
    signalDate?: string;
    entryBasis?: EntryBasis;
    netPnlPct?: number;
    confidence?: Candidate["confidence"];
  };
  return {
    ...t,
    signalDate: legacy.signalDate ?? t.entryDate,
    entryBasis: legacy.entryBasis ?? "legacy",
    // Older rows stored only gross P&L. Apply the current cost model so
    // lifetime statistics do not mix gross and net numbers.
    netPnlPct: legacy.netPnlPct ?? round2(t.pnlPct - ROUND_TRIP_COST_PCT),
    confidence: legacy.confidence,
  };
}

let trades: TrackedTrade[] = readJson<TrackedTrade[]>(TRADES_FILE, []).map(normalizeTrade);
let archivedTrades: TrackedTrade[] = readJson<TrackedTrade[]>(TRADES_ARCHIVE_FILE, []).map(
  normalizeTrade
);
let scans: ScanRecord[] = readJson<ScanRecord[]>(SCANS_FILE, []);

export function getTrades(): TrackedTrade[] {
  return trades;
}

/** Current plus archived rows, for lifetime statistics and benchmarking. */
export function getAllTrades(): TrackedTrade[] {
  return [...trades, ...archivedTrades];
}

export function getArchivedTradeCount(): number {
  return archivedTrades.length;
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

/** Move the oldest resolved rows out of the hot ledger once it grows past the cap. */
function archiveResolvedTrades(): void {
  const resolved = trades.filter((t) => t.status !== "open");
  if (resolved.length <= MAX_RETAINED_RESOLVED) return;
  const overflow = resolved.length - MAX_RETAINED_RESOLVED;
  const oldest = resolved
    .slice()
    .sort((a, b) => (a.resolvedAt ?? a.openedAt).localeCompare(b.resolvedAt ?? b.openedAt))
    .slice(0, overflow);
  const ids = new Set(oldest.map((t) => t.id));
  archivedTrades = [...archivedTrades, ...oldest];
  trades = trades.filter((t) => !ids.has(t.id));
  writeJson(TRADES_ARCHIVE_FILE, archivedTrades);
  writeJson(TRADES_FILE, trades);
  console.log(`[tracker] archived ${oldest.length} resolved trade(s)`);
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
  skippedInvalid: number;
} {
  const opened: TrackedTrade[] = [];
  let skippedDuplicate = 0;
  let skippedConflict = 0;
  let skippedFiltered = 0;
  let skippedInvalid = 0;

  for (const c of candidates) {
    if (c.finalSignal === "CONFLICT") {
      skippedConflict++;
      continue;
    }
    if (c.filtered) {
      skippedFiltered++;
      continue;
    }
    // A non-conflict candidate without levels or a horizon cannot be tracked;
    // do not let a null slip through a type assertion into the ledger.
    if (c.targetPrice === null || c.stopLoss === null || c.durationDays === null) {
      skippedInvalid++;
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

    // The signal is anchored to the completed bar that produced it, not to
    // "today": a scan during the session must not treat the prior close as an
    // executable entry.
    const signalDate = c.lastBarDate || sessionDate;
    const trade: TrackedTrade = {
      id: `${c.symbol}-${c.finalSignal}-${Date.now().toString(36)}`,
      symbol: c.symbol,
      name: c.name,
      direction: c.finalSignal,
      entryPrice: c.currentPrice,
      targetPrice: c.targetPrice,
      stopLoss: c.stopLoss,
      expectedDays: c.durationDays,
      agreeCount: c.agreeCount,
      totalEngines: c.totalEngines,
      enginesEvaluated: c.enginesEvaluated,
      engines: c.signals.filter((s) => s.signal === c.finalSignal).map((s) => s.engine),
      confidence: c.confidence,
      openedAt: new Date().toISOString(),
      signalDate,
      entryDate: signalDate,
      entryBasis: "signal_close",
      lastPrice: c.currentPrice,
      lastPricedAt: new Date().toISOString(),
      lastSpreadPct: null,
      pnlPct: 0,
      netPnlPct: round2(-ROUND_TRIP_COST_PCT),
      status: "open",
      resolvedAt: null,
      resolvePrice: null,
      daysOpen: 0,
      lastSessionDate: signalDate,
      scanId,
    };
    trades.push(trade);
    opened.push(trade);
  }

  if (opened.length) writeJson(TRADES_FILE, trades);
  return { opened, skippedDuplicate, skippedConflict, skippedFiltered, skippedInvalid };
}

/** The subset of a daily candle the resolver needs. */
export interface DailyBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * Fill a provisional entry at the next session's open, then walk completed
 * daily bars for target/stop touches.
 *
 * A single quote can miss an intraday excursion entirely: a name that tagged
 * its target and fell back between scans would otherwise stay open forever.
 * Bars carry the session high/low, so resolution matches the backtester. When
 * one bar spans both levels the stop wins, the same pessimistic rule the
 * backtest uses.
 */
export function applyBarsToTrade(
  trade: TrackedTrade,
  bars: DailyBar[],
  sessionDate: string
): { filled: boolean; resolved: boolean; marked: boolean } {
  if (trade.status !== "open") return { filled: false, resolved: false, marked: false };
  if (
    !Number.isFinite(trade.entryPrice) ||
    !Number.isFinite(trade.targetPrice) ||
    !Number.isFinite(trade.stopLoss)
  ) {
    return { filled: false, resolved: false, marked: false };
  }

  const sorted = [...bars].sort((a, b) => a.date.localeCompare(b.date));
  let filled = false;

  if (trade.entryBasis === "signal_close") {
    const fill = sorted.find((b) => b.date > trade.signalDate);
    if (!fill) return { filled: false, resolved: false, marked: false };
    trade.entryPrice = fill.open;
    trade.entryDate = fill.date;
    trade.entryBasis = "next_open";
    filled = true;
  }

  // A next-open entry happens at the open, so that session's high/low is
  // tradeable and must be checked. A legacy entry is the signal close, whose
  // own bar predates the entry and must not be used.
  const includeEntryBar = trade.entryBasis === "next_open";
  const afterEntry = sorted.filter((b) =>
    includeEntryBar ? b.date >= trade.entryDate : b.date > trade.entryDate
  );
  const latest =
    afterEntry[afterEntry.length - 1] ?? sorted.find((b) => b.date === trade.entryDate);
  const isBuy = trade.direction === "BUY";
  let resolved = false;

  for (const bar of afterEntry) {
    const daysOpen = sessionsBetween(trade.entryDate, bar.date);
    const hitStop = isBuy ? bar.low <= trade.stopLoss : bar.high >= trade.stopLoss;
    const hitTarget = isBuy ? bar.high >= trade.targetPrice : bar.low <= trade.targetPrice;

    if (hitStop || hitTarget) {
      // Stop first when both levels are inside the bar: no intrabar path is
      // knowable, so take the non-flattering read.
      const resolvePrice = hitStop ? trade.stopLoss : trade.targetPrice;
      trade.status = hitStop ? "stop_hit" : "target_hit";
      trade.resolvePrice = resolvePrice;
      trade.resolvedAt = new Date().toISOString();
      trade.lastPrice = resolvePrice;
      trade.lastPricedAt = trade.resolvedAt;
      trade.lastSessionDate = bar.date;
      trade.daysOpen = daysOpen;
      trade.pnlPct = pnlFor(trade.direction, trade.entryPrice, resolvePrice);
      trade.netPnlPct = netPnlFor(trade.direction, trade.entryPrice, resolvePrice);
      resolved = true;
      break;
    }

    // No touch by the first bar past the horizon: expire there. Checking later
    // bars would let a trade resolve days after its own hold window ended.
    if (daysOpen > trade.expectedDays) {
      trade.status = "expired";
      trade.resolvePrice = bar.close;
      trade.resolvedAt = new Date().toISOString();
      trade.lastPrice = bar.close;
      trade.lastPricedAt = trade.resolvedAt;
      trade.lastSessionDate = bar.date;
      trade.daysOpen = daysOpen;
      trade.pnlPct = pnlFor(trade.direction, trade.entryPrice, bar.close);
      trade.netPnlPct = netPnlFor(trade.direction, trade.entryPrice, bar.close);
      resolved = true;
      break;
    }
  }

  if (!resolved && latest) {
    trade.lastPrice = latest.close;
    trade.lastPricedAt = `${latest.date}T21:00:00.000Z`;
    trade.lastSessionDate = latest.date;
    trade.daysOpen = sessionsBetween(trade.entryDate, latest.date);
    trade.pnlPct = pnlFor(trade.direction, trade.entryPrice, latest.close);
    trade.netPnlPct = netPnlFor(trade.direction, trade.entryPrice, latest.close);
  }

  return { filled, resolved, marked: Boolean(latest) };
}

/**
 * Apply daily bars to every open trade. Symbols without bars are left alone;
 * the quote-based pass still marks them.
 */
export function applyDailyBarsToTrades(
  barsBySymbol: Map<string, DailyBar[]>,
  sessionDate: string
): { filled: number; resolved: number; marked: number } {
  let filled = 0;
  let resolved = 0;
  let marked = 0;
  for (const trade of trades) {
    if (trade.status !== "open") continue;
    const bars = barsBySymbol.get(trade.symbol);
    if (!bars?.length) continue;
    const result = applyBarsToTrade(trade, bars, sessionDate);
    if (result.filled) filled++;
    if (result.resolved) resolved++;
    if (result.marked) marked++;
  }
  if (filled || resolved || marked) writeJson(TRADES_FILE, trades);
  if (resolved) archiveResolvedTrades();
  return { filled, resolved, marked };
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
  prices: Map<string, { price: number; ts: string; spreadPct: number }>
): { updated: number; resolved: number; unpriced: string[] } {
  let updated = 0;
  let resolved = 0;
  const unpriced: string[] = [];

  for (const trade of trades) {
    if (trade.status !== "open") continue;
    // A provisional entry has no executable fill yet. Let the next-open bar
    // provide it; a quote must not be used to mark or resolve it first.
    if (trade.entryBasis === "signal_close") continue;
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
    trade.lastSessionDate = quoteDay;
    // Count sessions to the quote's own date, not to a wall-clock "today".
    // While the market is open, including the unfinished session would expire
    // a trade a session early.
    trade.daysOpen = sessionsBetween(trade.entryDate, quoteDay);
    trade.pnlPct = pnlFor(trade.direction, trade.entryPrice, price);
    trade.netPnlPct = netPnlFor(trade.direction, trade.entryPrice, price);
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
  if (resolved) archiveResolvedTrades();
  return { updated, resolved, unpriced };
}

export interface TrackerSummary {
  open: number;
  targetHits: number;
  stopHits: number;
  expired: number;
  resolved: number;
  winRate: number | null;
  /** Average net P&L after modeled costs. */
  avgPnl: number | null;
  /** Average gross P&L before modeled costs, for comparison. */
  avgGrossPnl: number | null;
  avgWinPnl: number | null;
  avgLossPnl: number | null;
}

export function summarize(): TrackerSummary {
  const all = [...trades, ...archivedTrades];
  const open = trades.filter((t) => t.status === "open");
  const targetHits = all.filter((t) => t.status === "target_hit");
  const stopHits = all.filter((t) => t.status === "stop_hit");
  const expired = all.filter((t) => t.status === "expired");
  const resolved = [...targetHits, ...stopHits, ...expired];

  const mean = (xs: number[]) =>
    xs.length ? round2(xs.reduce((a, b) => a + b, 0) / xs.length) : null;

  return {
    open: open.length,
    targetHits: targetHits.length,
    stopHits: stopHits.length,
    expired: expired.length,
    resolved: resolved.length,
    // A win is any resolved trade that ended profitable after costs, which
    // includes an expired trade that still closed in the money.
    winRate: resolved.length
      ? round2((resolved.filter((t) => netOf(t) > 0).length / resolved.length) * 100)
      : null,
    avgPnl: mean(resolved.map(netOf)),
    avgGrossPnl: mean(resolved.map((t) => t.pnlPct)),
    avgWinPnl: mean(resolved.filter((t) => netOf(t) > 0).map(netOf)),
    avgLossPnl: mean(resolved.filter((t) => netOf(t) <= 0).map(netOf)),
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
  const resolved = [...trades, ...archivedTrades].filter((t) => t.status !== "open");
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
      const wins = group.filter((t) => netOf(t) > 0).length;
      const rMultiples = group.map((t) => {
        const riskPct = t.entryPrice ? (Math.abs(t.entryPrice - t.stopLoss) / t.entryPrice) * 100 : 0;
        return riskPct > 0 ? netOf(t) / riskPct : 0;
      });
      return {
        engine,
        trades: group.length,
        wins,
        winRate: round2((wins / group.length) * 100),
        avgPnl: mean(group.map(netOf)),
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
  archivedTrades = [];
  writeJson(TRADES_FILE, trades);
  writeJson(TRADES_ARCHIVE_FILE, archivedTrades);
}
