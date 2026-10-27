/**
 * Scan job.
 *
 * A scan is a background job: the HTTP request returns immediately and the UI
 * polls for progress. Scans are serialized so two clicks cannot interleave.
 *
 * Coverage is never overstated. If any symbol fails, the shortfall is reported
 * prominently rather than folded into a confident-looking result.
 */
import {
  fetchDailyBars,
  fetchMinuteBars,
  fetchLatestQuotes,
  fetchClock,
  fetchCalendar,
  FeedNotEntitledError,
  RateLimitError,
  loadCredentials,
  hasCredentials,
  type AlpacaBar,
  type MarketClock,
} from "../auth/alpaca.js";
import { SP500, SP500_COUNT } from "../engine/sp500.js";
import {
  evaluate,
  evaluateIntraday,
  mergeIntraday,
  stripIncompleteSession,
  toCandles,
  toMinuteBars,
  MIN_REWARD_RISK,
  DAILY_ENGINE_NAMES,
  INTRADAY_ENGINE_NAMES,
  type Candle,
  type Candidate,
} from "../engine/signals.js";
import { computeRegime, regimeVeto } from "../engine/regime.js";
import { filterCandidates, parseDirections } from "../engine/directions.js";
import {
  etDate,
  startDateForSessions,
  etDateAddDays,
  todayBarIsComplete,
} from "../engine/calendar.js";
import {
  applyDailyBarsToTrades,
  openTradesForCandidates,
  repriceTrades,
  saveScan,
  updateScan,
  reconcileScans,
  getArchivedTradeCount,
  getAllTrades,
  getScans,
  getTrades,
  setMarketHolidays,
  summarize,
  engineScorecard,
  type DailyBar,
  type ScanRecord,
} from "../tracker/trades.js";
import { buildNarrative } from "../server/narrative.js";
import { computeLivePerformance } from "../tracker/performance.js";
import { readJson, writeJson } from "../store.js";

const CANDIDATES_FILE = "candidates.json";
const SESSIONS_FOR_INDICATORS = 252;
/** How many daily candidates get the intraday stage. */
const INTRADAY_SHORTLIST = 24;
/**
 * Calendar days of 1Min history to request.
 *
 * Measured against the live API: a 3-day window returns ~2,600 bars across 4
 * sessions in a SINGLE page, while a 7-day window returns ~4,200 and an
 * 11-day window pushes a single symbol past 7,400 bars, saturating the
 * 10,000-point cap and forcing long paging chains. Three days is the widest
 * window that stays inside one page per symbol.
 */
const INTRADAY_SESSIONS = 3;
/** Cap the per-poll trade payload; open positions are always included. */
const MAX_DASHBOARD_TRADES = 1000;

export interface ScanProgress {
  running: boolean;
  startedAt: string | null;
  elapsedMs: number;
  phase: string;
  symbolsRequested: number;
  symbolsScanned: number;
  symbolsFailed: number;
  feed: string | null;
  message: string | null;
}

const progress: ScanProgress = {
  running: false,
  startedAt: null,
  elapsedMs: 0,
  phase: "idle",
  symbolsRequested: 0,
  symbolsScanned: 0,
  symbolsFailed: 0,
  feed: null,
  message: null,
};

let activeScan: Promise<ScanRecord> | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;

/** Feeds tried in order; the first that is entitled wins. */
const FEED_CHAIN = ["sip", "iex"];

/**
 * Opt-in scan filters, both OFF by default.
 *
 * The backtest showed the regime gate halving trade count without turning a
 * negative expectancy positive, so neither filter is presumed to help. They are
 * available to measure live and can be enabled via the environment.
 */
const REGIME_GATE = (process.env.SWINGMAN_REGIME_GATE || "false").toLowerCase() === "true";
const MIN_DOLLAR_VOLUME = Number(process.env.SWINGMAN_MIN_DOLLAR_VOLUME || "0") || 0;

/**
 * Paper-variant controls. The main service leaves both unset (BUY+SELL, no
 * variant label); a long-only process sets SWINGMAN_DIRECTIONS=BUY and its own
 * SWINGMAN_DATA_DIR so the two ledgers never mix.
 */
const ALLOWED_DIRECTIONS = parseDirections(process.env.SWINGMAN_DIRECTIONS);
const VARIANT = (process.env.SWINGMAN_VARIANT || "").trim() || null;

/** Average dollar volume (close x volume) over the last `bars` sessions. */
function avgDollarVolume(candles: Candle[], bars = 20): number {
  const n = Math.min(bars, candles.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = candles.length - n; i < candles.length; i++) {
    sum += candles[i].close * candles[i].volume;
  }
  return sum / n;
}

/** 0 = tradable, 1 = filtered (low reward/risk), 2 = conflict. */
function candidateRank(c: Candidate): number {
  if (c.finalSignal === "CONFLICT") return 2;
  if (c.filtered) return 1;
  return 0;
}

/**
 * Ranking used both to pick the intraday shortlist and to order the final
 * list: tradable candidates first, then filtered, then conflicts, each group
 * by how many engines agree and then by symbol so the order is stable.
 */
function sortCandidates(a: Candidate, b: Candidate): number {
  const byRank = candidateRank(a) - candidateRank(b);
  if (byRank !== 0) return byRank;
  return b.agreeCount - a.agreeCount || a.symbol.localeCompare(b.symbol);
}

export function getProgress(): ScanProgress {
  if (progress.running && progress.startedAt) {
    progress.elapsedMs = Date.now() - new Date(progress.startedAt).getTime();
  }
  return { ...progress };
}

function startElapsedTicker(): void {
  if (ticker) return;
  ticker = setInterval(() => {
    if (progress.running && progress.startedAt) {
      progress.elapsedMs = Date.now() - new Date(progress.startedAt).getTime();
    }
  }, 250);
}

function stopElapsedTicker(): void {
  if (ticker) {
    clearInterval(ticker);
    ticker = null;
  }
}

let cachedFeed: string | null = null;
let cachedFeedChecked = false;

// Seed the in-memory feed from the last persisted scan so a restart does not
// report "unresolved" while the candidates table still shows the feed that
// produced its data. It stays unverified until the next scan confirms it.
(() => {
  try {
    const persisted = readJson<CandidatesFile | null>(CANDIDATES_FILE, null);
    if (persisted?.feed) cachedFeed = persisted.feed;
  } catch {
    /* first run, no file yet */
  }
})();

// A crash mid-scan leaves a record claiming to still be running. Clear those
// before anything reads the history.
reconcileScans();

/**
 * Pick a feed this key is actually entitled to.
 *
 * Verified: this key carries SIP entitlement (consolidated-tape volume is
 * ~32x the IEX volume for the same session). A free Basic key is IEX-only, so
 * the chain falls through rather than erroring. The chosen feed is surfaced in
 * the UI, because claiming SIP coverage we do not have would be a lie.
 */
async function resolveFeed(): Promise<string> {
  if (cachedFeed && cachedFeedChecked) return cachedFeed;
  for (const feed of FEED_CHAIN) {
    try {
      await fetchDailyBars(["AAPL"], {
        feed,
        days: 5,
        start: startDateForSessions(5),
        end: etDate(),
      });
      cachedFeed = feed;
      cachedFeedChecked = true;
      console.log(`[scan] feed resolved to "${feed}"`);
      return feed;
    } catch (e) {
      const reason = e instanceof FeedNotEntitledError ? "not entitled" : (e as Error).message;
      console.warn(`[scan] feed "${feed}" unavailable: ${reason}`);
    }
  }
  cachedFeedChecked = true;
  throw new Error("No entitled market-data feed. Check the subscription on this key.");
}

export function getFeedInfo(): { feed: string | null; entitled: boolean; verified: boolean } {
  return {
    feed: cachedFeed,
    // Only a live probe in this process proves entitlement. A feed restored
    // from disk tells us what produced the current data, not that this key
    // can still reach it, so it is reported as unverified.
    entitled: cachedFeedChecked && cachedFeed !== null,
    verified: cachedFeedChecked,
  };
}

/**
 * Refresh the set of exchange holidays used to count trading sessions.
 *
 * Derived from Alpaca's calendar: any weekday in [earliest open entry, today]
 * the calendar does not list as a trading day is a holiday. On failure the
 * weekday-only count stays in place rather than a fabricated one.
 */
async function syncMarketHolidays(): Promise<void> {
  const open = getTrades().filter((t) => t.status === "open");
  if (open.length === 0) return;
  const from = open.reduce(
    (min, t) => (t.entryDate < min ? t.entryDate : min),
    open[0].entryDate
  );
  const to = etDate();
  try {
    const calendar = await fetchCalendar(from, to);
    const trading = new Set(calendar.map((d) => d.date));
    const holidays: string[] = [];
    for (let cur = from; cur <= to; cur = etDateAddDays(cur, 1)) {
      const dow = new Date(`${cur}T00:00:00Z`).getUTCDay();
      if (dow !== 0 && dow !== 6 && !trading.has(cur)) holidays.push(cur);
    }
    setMarketHolidays(holidays);
  } catch (e) {
    console.warn(`[scan] calendar lookup failed; using weekday count: ${(e as Error).message}`);
  }
}

interface SymbolData {
  candles: Candle[];
  raw: AlpacaBar[];
}

export async function runScan(trigger: string): Promise<ScanRecord> {
  if (activeScan) return activeScan;

  const startedAt = new Date().toISOString();
  const id = `scan-${Date.now().toString(36)}`;
  const record: ScanRecord = {
    id,
    startedAt,
    finishedAt: null,
    trigger,
    status: "running",
    symbolsRequested: SP500_COUNT,
    symbolsScanned: 0,
    symbolsFailed: 0,
    candidateCount: 0,
    conflictCount: 0,
    filteredCount: 0,
    tradesOpened: 0,
    durationMs: null,
    feed: "",
    marketOpen: false,
    errors: [],
  };
  saveScan(record);

  progress.running = true;
  progress.startedAt = startedAt;
  progress.elapsedMs = 0;
  progress.phase = "starting";
  progress.symbolsRequested = SP500_COUNT;
  progress.symbolsScanned = 0;
  progress.symbolsFailed = 0;
  progress.message = null;
  startElapsedTicker();

  activeScan = executeScan(record, id)
    .then((result) => result)
    .finally(() => {
      progress.running = false;
      progress.phase = "idle";
      stopElapsedTicker();
      activeScan = null;
    });

  return activeScan;
}

async function executeScan(record: ScanRecord, id: string): Promise<ScanRecord> {
  const startMs = Date.now();
  const today = etDate();

  try {
    if (!hasCredentials(loadCredentials())) {
      throw new Error("Missing APCA_API_KEY_ID / APCA_API_SECRET_KEY in .env");
    }

    progress.phase = "checking market clock";
    let marketOpen: boolean | null = null;
    let marketClock: MarketClock | null = null;
    try {
      marketClock = await fetchClock();
      marketOpen = marketClock.isOpen;
      progress.message = `Market ${marketClock.isOpen ? "OPEN" : "CLOSED"}`;
    } catch (e) {
      progress.message = `Market clock unavailable: ${(e as Error).message}`;
      console.warn(`[scan] clock lookup failed: ${(e as Error).message}`);
    }

    // After the close today's bar is complete and must be kept; before/during
    // the session it is still forming and is stripped.
    const includeTodayBar = todayBarIsComplete(marketClock, today);

    const feed = await resolveFeed();
    progress.feed = feed;
    record.feed = feed;
    record.marketOpen = marketOpen;
    updateScan(id, { feed, marketOpen });

    progress.phase = `fetching ${SESSIONS_FOR_INDICATORS} daily bars for ${SP500_COUNT} symbols`;
    const start = startDateForSessions(SESSIONS_FOR_INDICATORS);
    const end = today;

    const { bars, pagesFetched } = await fetchDailyBars(
      SP500.map((c) => c.symbol),
      { feed, days: SESSIONS_FOR_INDICATORS, start, end }
    );
    progress.phase = `fetched ${bars.size} symbols across ${pagesFetched} requests`;
    progress.symbolsScanned = bars.size;

    // SPY is an ETF, not an S&P 500 constituent, so it is fetched separately for
    // the regime read rather than folded into the candidate universe.
    let spyCandles: Candle[] = [];
    try {
      const spy = await fetchDailyBars(["SPY"], {
        feed,
        days: SESSIONS_FOR_INDICATORS,
        start,
        end,
      });
      spyCandles = stripIncompleteSession(
        toCandles(spy.bars.get("SPY") ?? []),
        today,
        includeTodayBar
      );
    } catch (e) {
      console.warn(`[scan] SPY fetch for regime failed: ${(e as Error).message}`);
    }

    const failed: string[] = [];
    const data = new Map<string, SymbolData>();
    for (const [symbol, raw] of bars) {
      const candles = stripIncompleteSession(toCandles(raw), today, includeTodayBar);
      if (candles.length < 60) {
        failed.push(`${symbol}: only ${candles.length} usable bars`);
        continue;
      }
      data.set(symbol, { candles, raw });
    }

    progress.symbolsFailed = failed.length;
    const usable = [...data.entries()];
    if (usable.length === 0) {
      throw new Error("No symbol returned enough history to evaluate.");
    }

    progress.phase = `running ${DAILY_ENGINE_NAMES.length} daily engines`;
    const regime = computeRegime(spyCandles, usable.map(([, entry]) => entry.candles));
    let candidates: Candidate[] = [];
    let illiquidCount = 0;
    let gatedCount = 0;
    for (const [symbol, entry] of usable) {
      if (MIN_DOLLAR_VOLUME > 0 && avgDollarVolume(entry.candles) < MIN_DOLLAR_VOLUME) {
        illiquidCount++;
        continue;
      }
      const meta = SP500.find((c) => c.symbol === symbol);
      const result = evaluate(symbol, meta?.name ?? symbol, entry.candles);
      if (!result) continue;
      if (
        REGIME_GATE &&
        result.finalSignal !== "CONFLICT" &&
        regimeVeto(result.finalSignal, regime)
      ) {
        gatedCount++;
        continue;
      }
      candidates.push(result);
    }

    // Rank BEFORE choosing the intraday shortlist. Without this the shortlist
    // is whatever order the bar map happened to iterate in, so the intraday
    // stage lands on arbitrary names instead of the strongest signals.
    candidates.sort(sortCandidates);
    // Apply the direction allow-list before choosing the intraday shortlist so
    // a long-only variant does not spend requests on names it will not take.
    candidates = filterCandidates(candidates, ALLOWED_DIRECTIONS);

    /* ---- Stage 2: intraday engines on the daily shortlist ---- */
    // Intraday history is only retrievable for roughly the last 7 sessions, so
    // running it over all 503 would waste requests and leave most symbols too
    // thin to profile. Only the strongest daily candidates get it, and filtered
    // ones are skipped: spending requests on a trade we will not take is waste.
    const shortlist = candidates
      .filter((c) => c.finalSignal !== "CONFLICT" && !c.filtered)
      .slice(0, INTRADAY_SHORTLIST);
    let intradayEvaluated = 0;
    let intradayUnavailable = 0;
    let intradayFetchFailed = false;
    let intradayFetchError: string | null = null;

    if (shortlist.length) {
      progress.phase = `fetching intraday bars for ${shortlist.length} shortlisted symbols`;
      try {
        // The market clock is authoritative about the latest usable session,
        // but 1Min data always trails the current bar, so pull a window that
        // starts several sessions back to guarantee multiple full sessions.
        const intradayStart = etDateAddDays(today, -INTRADAY_SESSIONS);
        const minuteBars = await fetchMinuteBars(
          shortlist.map((c) => c.symbol),
          { feed, start: intradayStart, end: today }
        );
        progress.phase = `running ${INTRADAY_ENGINE_NAMES.length} intraday engines on ${minuteBars.size} symbols`;

        const bySymbol = new Map(candidates.map((c) => [c.symbol, c]));
        for (const [symbol, bars] of minuteBars) {
          const candidate = bySymbol.get(symbol);
          if (!candidate) continue;
          const minute = toMinuteBars(bars);
          // Thin intraday history is not usable evidence. Count it separately
          // instead of merging a vote built on a handful of bars.
          if (minute.length < 30) {
            intradayUnavailable++;
            continue;
          }
          const { signals, detail } = evaluateIntraday(minute);
          intradayEvaluated++;
          const merged = mergeIntraday(
            candidate,
            signals,
            detail,
            minute,
            data.get(symbol)?.candles
          );
          bySymbol.set(symbol, merged);
        }
        candidates = [...bySymbol.values()];
      } catch (e) {
        // A failed intraday stage must NOT invalidate the daily result. The
        // scan still returns 5-engine candidates, and the shortfall is stated
        // as a fetch failure rather than as "no usable history".
        intradayFetchFailed = true;
        intradayFetchError = (e as Error).message;
        console.warn(`[scan] intraday stage skipped: ${intradayFetchError}`);
      }
    }

    // A merge can flip a name; apply the allow-list once more before counts.
    candidates = filterCandidates(candidates, ALLOWED_DIRECTIONS);

    const conflictCount = candidates.filter((c) => c.finalSignal === "CONFLICT").length;
    const filteredCount = candidates.filter(
      (c) => c.finalSignal !== "CONFLICT" && c.filtered
    ).length;
    // Re-rank after the merge: intraday votes change agreeCount, so the order
    // chosen for the shortlist is no longer the final one.
    candidates.sort(sortCandidates);

    const {
      opened,
      skippedDuplicate,
      skippedConflict,
      skippedFiltered,
      skippedInvalid,
    } = openTradesForCandidates(candidates, id, today);
    console.log(
      `[scan] opened ${opened.length} trades, skipped ${skippedDuplicate} duplicate, ${skippedConflict} conflict, ${skippedFiltered} filtered, ${skippedInvalid} invalid`
    );

    // The newest COMPLETED session actually present in the data. When the
    // market is open this is the prior close, because the in-progress bar is
    // stripped, so the UI can say "as of <date>" rather than implying live data.
    const lastBarDate =
      [...data.values()].reduce<string | null>(
        (max, entry) => {
          const d = entry.candles[entry.candles.length - 1]?.date ?? null;
          return d && (!max || d > max) ? d : max;
        },
        null
      ) ?? null;

    // Completed daily bars are authoritative for entries and exits. A quote
    // only sees the instant it was taken, so a target that traded and pulled
    // back between scans would otherwise go unresolved.
    progress.phase = "applying daily bars to open trades";
    await syncMarketHolidays();
    const barMap = new Map<string, DailyBar[]>();
    for (const [symbol, entry] of data) {
      barMap.set(
        symbol,
        entry.candles.map((c) => ({
          date: c.date,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }))
      );
    }
    const barUpdates = applyDailyBarsToTrades(barMap, lastBarDate ?? today);
    if (barUpdates.filled || barUpdates.resolved) {
      console.log(
        `[scan] daily bars filled ${barUpdates.filled}, resolved ${barUpdates.resolved} trade(s)`
      );
    }

    // Re-price still-open trades against fresh quotes so the tracker stays current.
    const openSymbols = [
      ...new Set(getTrades().filter((t) => t.status === "open").map((t) => t.symbol)),
    ];
    if (openSymbols.length) {
      progress.phase = `re-pricing ${openSymbols.length} open trades`;
      try {
        const quotes = await fetchLatestQuotes(openSymbols, feed);
        repriceTrades(quotes);
      } catch (e) {
        console.warn(`[scan] reprice skipped: ${(e as Error).message}`);
      }
    }

    writeJson(CANDIDATES_FILE, {
      scanId: id,
      generatedAt: new Date().toISOString(),
      feed,
      marketOpen,
      lastBarDate,
      sessionDate: today,
      // Persisted so the dashboard can compare closed live trades to SPY
      // without making a market-data request on every poll.
      spyBars: spyCandles.map((c) => ({ date: c.date, close: c.close })),
      variant: VARIANT,
      directions: [...ALLOWED_DIRECTIONS],
      dailyEngineCount: DAILY_ENGINE_NAMES.length,
      intradayEngineCount: INTRADAY_ENGINE_NAMES.length,
      intradayShortlist: shortlist.length,
      intradayEvaluated,
      intradayUnavailable,
      intradayFetchFailed,
      intradayFetchError,
      engineNames: [...DAILY_ENGINE_NAMES, ...INTRADAY_ENGINE_NAMES],
      regime,
      filters: {
        regimeGate: REGIME_GATE,
        minDollarVolume: MIN_DOLLAR_VOLUME,
        illiquidCount,
        gatedCount,
      },
      // Order flow is not implemented: Alpaca equity trades carry no taker
      // side. Stated in the payload so the UI never implies otherwise.
      excludedEngines: ["ORDER_FLOW"],
      symbolsRequested: SP500_COUNT,
      symbolsScanned: data.size,
      symbolsFailed: failed.length,
      filteredCount,
      candidates,
      errors: failed.slice(0, 25),
    });

    const durationMs = Date.now() - startMs;
    const shortfall = failed.length;
    // The message must state how many symbols actually got the full engine
    // set, otherwise the vote looks like a full-coverage 8-engine result when
    // most rows were decided by 5 engines alone.
    const fullCoverage = intradayEvaluated;
    const missing = Math.max(0, shortlist.length - fullCoverage - intradayUnavailable);
    const coverageNote =
      shortlist.length === 0
        ? ` No daily candidates to extend intraday.`
        : intradayFetchFailed
          ? ` INTRADAY UNAVAILABLE: the intraday fetch failed (${intradayFetchError ?? "unknown error"}); these results use ${DAILY_ENGINE_NAMES.length} engines only.`
          : fullCoverage > 0
            ? ` ${DAILY_ENGINE_NAMES.length} daily engines on all ${data.size} symbols; intraday engines applied to ${fullCoverage}/${shortlist.length} shortlisted (${intradayUnavailable} lacked usable intraday history${missing ? `, ${missing} not returned` : ""}).`
            : ` INTRADAY INCOMPLETE: none of the ${shortlist.length} shortlisted symbols had usable intraday history; these results use ${DAILY_ENGINE_NAMES.length} engines only.`;

    const tradableCount = candidates.length - conflictCount - filteredCount;
    const message =
      shortfall > 0
        ? `Scan complete: ${candidates.length} candidates (${tradableCount} tradable, ${filteredCount} filtered below ${MIN_REWARD_RISK.toFixed(2)}x R/R, ${conflictCount} conflicts) from ${data.size}/${SP500_COUNT} symbols in ${(durationMs / 1000).toFixed(1)}s. PARTIAL: ${shortfall} symbols failed and are excluded.${coverageNote}`
        : `Scan complete: ${candidates.length} candidates (${tradableCount} tradable, ${filteredCount} filtered below ${MIN_REWARD_RISK.toFixed(2)}x R/R, ${conflictCount} conflicts) from ${data.size}/${SP500_COUNT} symbols in ${(durationMs / 1000).toFixed(1)}s. Full daily coverage.${coverageNote}`;

    updateScan(id, {
      status: "complete",
      finishedAt: new Date().toISOString(),
      symbolsScanned: data.size,
      symbolsFailed: failed.length,
      candidateCount: candidates.length,
      conflictCount,
      filteredCount,
      tradesOpened: opened.length,
      durationMs,
      errors: failed.slice(0, 25),
      message,
    });
    console.log(`[scan] ${message}`);
    progress.message = message;
    return { ...record, status: "complete", durationMs, message };
  } catch (e) {
    const message = (e as Error).message;
    const isRateLimit = e instanceof RateLimitError;
    console.error(`[scan] failed: ${message}`);
    updateScan(id, {
      status: "failed",
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startMs,
      message: isRateLimit
        ? `Rate limited by Alpaca. ${message}`
        : `Scan failed: ${message}`,
      errors: [message],
    });
    progress.message = `Scan failed: ${message}`;
    return { ...record, status: "failed", message: progress.message };
  }
}

export interface CandidatesFile {
  scanId: string;
  generatedAt: string;
  feed: string;
  marketOpen: boolean | null;
  lastBarDate: string | null;
  sessionDate: string;
  /** Paper-variant label and the directions it was allowed to take. */
  variant?: string | null;
  directions?: string[];
  /** Daily SPY closes over the scan window, for live-vs-benchmark comparison. */
  spyBars?: { date: string; close: number }[];
  symbolsRequested: number;
  symbolsScanned: number;
  symbolsFailed: number;
  dailyEngineCount?: number;
  intradayEngineCount?: number;
  intradayShortlist?: number;
  intradayEvaluated?: number;
  intradayUnavailable?: number;
  /** True when the intraday fetch itself failed, not merely returned thin data. */
  intradayFetchFailed?: boolean;
  intradayFetchError?: string | null;
  /** Candidates marked filtered for reward/risk below MIN_REWARD_RISK. */
  filteredCount?: number;
  engineNames?: string[];
  excludedEngines?: string[];
  /** Market regime read, for the dashboard. */
  regime?: import("../engine/regime.js").MarketRegime;
  /** Which opt-in filters ran and how many candidates they removed. */
  filters?: {
    regimeGate: boolean;
    minDollarVolume: number;
    illiquidCount: number;
    gatedCount: number;
  };
  candidates: Candidate[];
  errors: string[];
}

export function loadCandidates(): CandidatesFile | null {
  return readJson<CandidatesFile | null>(CANDIDATES_FILE, null);
}

/** Manual re-price of the tracker, independent of a full scan. */
export async function refreshPrices(): Promise<{
  updated: number;
  resolved: number;
  filled: number;
  unpriced: string[];
  feed: string;
}> {
  const open = getTrades().filter((t) => t.status === "open");
  if (open.length === 0) {
    return {
      updated: 0,
      resolved: 0,
      filled: 0,
      unpriced: [],
      feed: cachedFeed ?? "unknown",
    };
  }
  const feed = await resolveFeed();
  const today = etDate();
  await syncMarketHolidays();

  let marketClock: MarketClock | null = null;
  try {
    marketClock = await fetchClock();
  } catch (e) {
    console.warn(`[refresh] clock lookup failed: ${(e as Error).message}`);
  }
  const includeTodayBar = todayBarIsComplete(marketClock, today);

  // Completed bars fill pending next-open entries and catch target/stop touches
  // that a single latest quote cannot see.
  let filled = 0;
  let resolvedFromBars = 0;
  try {
    const daily = await fetchDailyBars(
      [...new Set(open.map((t) => t.symbol))],
      { feed, days: 30, start: startDateForSessions(30), end: today }
    );
    const barMap = new Map<string, DailyBar[]>();
    let latestCompleted: string | null = null;
    for (const [symbol, raw] of daily.bars) {
      const candles = stripIncompleteSession(toCandles(raw), today, includeTodayBar);
      barMap.set(
        symbol,
        candles.map((c) => ({
          date: c.date,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }))
      );
      const last = candles[candles.length - 1]?.date ?? null;
      if (last && (!latestCompleted || last > latestCompleted)) latestCompleted = last;
    }
    const barUpdates = applyDailyBarsToTrades(barMap, latestCompleted ?? today);
    filled = barUpdates.filled;
    resolvedFromBars = barUpdates.resolved;
  } catch (e) {
    console.warn(`[refresh] daily-bar pass skipped: ${(e as Error).message}`);
  }

  const stillOpen = getTrades().filter((t) => t.status === "open");
  if (!stillOpen.length) {
    return { updated: 0, resolved: resolvedFromBars, filled, unpriced: [], feed };
  }
  const quotes = await fetchLatestQuotes(
    [...new Set(stillOpen.map((t) => t.symbol))],
    feed
  );
  const result = repriceTrades(quotes);
  return {
    ...result,
    resolved: result.resolved + resolvedFromBars,
    filled,
    feed,
  };
}

export function dashboardState() {
  const candidates = loadCandidates();
  const trades = getTrades();
  const allTrades = getAllTrades();
  const scans = getScans();
  const summary = summarize();
  const scorecard = engineScorecard();
  const candList = candidates?.candidates ?? [];
  const lastScan = scans[0];
  const spyBars: Candle[] = (candidates?.spyBars ?? []).map((b) => ({
    date: b.date,
    open: b.close,
    high: b.close,
    low: b.close,
    close: b.close,
    volume: 0,
  }));
  const performance = computeLivePerformance(allTrades, spyBars);

  // Every open position stays visible; resolved history is capped so a long
  // ledger does not turn each 5s poll into a multi-megabyte response.
  const openTrades = trades.filter((t) => t.status === "open");
  const resolvedTrades = trades.filter((t) => t.status !== "open");
  const displayTrades = [
    ...openTrades,
    ...resolvedTrades.slice(
      -Math.max(0, MAX_DASHBOARD_TRADES - openTrades.length)
    ),
  ];

  const narrative = buildNarrative({
    nowISO: new Date().toISOString(),
    etDate: etDate(),
    marketOpen: candidates?.marketOpen ?? null,
    scan: candidates
      ? {
          generatedAt: candidates.generatedAt ?? null,
          feed: candidates.feed ?? null,
          symbolsScanned: candidates.symbolsScanned,
          symbolsRequested: candidates.symbolsRequested,
          symbolsFailed: candidates.symbolsFailed,
          candidateCount: candList.length,
          conflictCount: candList.filter((c) => c.finalSignal === "CONFLICT").length,
          filteredCount:
            candidates.filteredCount ??
            candList.filter((c) => c.finalSignal !== "CONFLICT" && c.filtered).length,
          durationMs: lastScan?.durationMs ?? null,
          lastBarDate: candidates.lastBarDate ?? null,
        }
      : null,
    candidates: candList,
    regime: candidates?.regime ?? null,
    summary,
    trades: displayTrades,
    scorecard,
    performance,
  });

  return {
    progress: getProgress(),
    feed: getFeedInfo(),
    variant: candidates?.variant ?? VARIANT,
    directions: candidates?.directions ?? [...ALLOWED_DIRECTIONS],
    candidates,
    trades: displayTrades,
    tradesTotal: trades.length,
    archivedTrades: getArchivedTradeCount(),
    scans: scans.slice(0, 10),
    summary,
    scorecard,
    performance,
    narrative,
  };
}
