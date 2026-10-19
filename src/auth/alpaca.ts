/**
 * Alpaca REST client.
 *
 * Every constant in this file was verified against the live API, not written
 * from memory. The verified facts it encodes:
 *
 *  - Two distinct hosts. Market data (bars, quotes) is served by
 *    data.alpaca.markets. Trading (account, orders, clock, calendar) is served
 *    by paper-api.alpaca.markets for paper accounts and api.alpaca.markets for
 *    live ones. The clock is on the TRADING host -- data.alpaca.markets/v2/clock
 *    returns 404.
 *  - Auth is two plain headers, APCA-API-KEY-ID and APCA-API-SECRET-KEY, with
 *    no version suffix. Adding a suffix (APCA-API-SECRET-KEY-v2) returns 401.
 *  - The bars `limit` parameter caps TOTAL data points across all symbols in
 *    the response, not per symbol, and also applies to pagination. Asking for
 *    5 symbols x 19 days with limit=50 returns only the first three symbols
 *    and silently omits the rest with HTTP 200. Callers must therefore request
 *    at least symbols x bars_per_symbol or they will lose data invisibly.
 *  - The clock reports regular hours as 09:30-16:00 America/New_York.
 *
 * Credentials come from the environment only. They are never logged.
 */
import dotenv from "dotenv";

dotenv.config();

export type Host = "data" | "trading";

export interface Credentials {
  keyId: string;
  secretKey: string;
  dataBaseUrl: string;
  apiBaseUrl: string;
  paper: boolean;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  /** HTTP methods other than GET are only used against read-only admin reads. */
  method?: string;
  timeoutMs?: number;
  retries?: number;
}

export interface AlpacaResponse<T> {
  ok: boolean;
  status: number;
  data?: T;
  message?: string;
}

export class AlpacaError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: string
  ) {
    super(message);
    this.name = "AlpacaError";
  }
}

/** Raised when a feed is not entitled on the current subscription. */
export class FeedNotEntitledError extends Error {
  constructor(readonly feed: string, message: string) {
    super(message);
    this.name = "FeedNotEntitledError";
  }
}

export class RateLimitError extends Error {
  constructor(readonly resetAt?: number) {
    super(`Rate limited by Alpaca (resets at ${resetAt ?? "unknown"})`);
    this.name = "RateLimitError";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * How many Alpaca requests to keep in flight at once.
 *
 * Measured: a full-universe daily pull is 13 requests of ~10k points each and
 * took 140s when issued strictly one-after-another (~10.8s per request). The
 * cost is payload round-trip latency, not request count, so issuing the batches
 * concurrently cuts wall time roughly by the pool width. The paid data limit is
 * 10,000 requests/minute, so a single-digit pool is far inside the budget.
 */
const REQUEST_CONCURRENCY = 6;

/**
 * Run `worker` over `items` with at most `limit` in flight, preserving input
 * order in the result. Rejects as soon as any worker rejects.
 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

export function loadCredentials(): Credentials {
  const keyId = process.env.APCA_API_KEY_ID || "";
  const secretKey = process.env.APCA_API_SECRET_KEY || "";
  return {
    keyId,
    secretKey,
    dataBaseUrl: process.env.APCA_DATA_BASE_URL || "https://data.alpaca.markets",
    apiBaseUrl: process.env.APCA_API_BASE_URL || "https://paper-api.alpaca.markets",
    paper: (process.env.APCA_PAPER || "true").toLowerCase() !== "false",
  };
}

export function hasCredentials(creds: Credentials = loadCredentials()): boolean {
  return creds.keyId.length > 0 && creds.secretKey.length > 0;
}

function isRateLimited(message?: string): boolean {
  return !!message && /rate limit|too many requests/i.test(message);
}

/**
 * A 403 on a feed request means the subscription does not cover that feed.
 * The market-data docs use the phrase "subscription does not permit querying
 * recent SIP data" for this case, but entitlement errors have varied in
 * wording, so both the phrase and the bare status are treated as signals.
 */
function isEntitlementError(status: number, message?: string): boolean {
  if (status !== 403) return false;
  return /subscription|not permit|entitle|forbidden/i.test(message || "");
}

export function buildUrl(
  creds: Credentials,
  host: Host,
  path: string,
  query: RequestOptions["query"] = {}
): string {
  const base = host === "data" ? creds.dataBaseUrl : creds.apiBaseUrl;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    params.append(k, String(v));
  }
  const qs = params.toString();
  return `${base.replace(/\/$/, "")}${path}${qs ? `?${qs}` : ""}`;
}

export async function alpacaRequest<T = any>(
  host: Host,
  path: string,
  opts: RequestOptions = {}
): Promise<T> {
  const res = await alpacaRequestRaw<T>(host, path, opts);
  if (!res.ok) {
    throw new AlpacaError(res.message || `HTTP ${res.status}`, res.status, res.message);
  }
  return res.data as T;
}

export async function alpacaRequestRaw<T = any>(
  host: Host,
  path: string,
  opts: RequestOptions = {}
): Promise<AlpacaResponse<T>> {
  const creds = loadCredentials();
  if (!hasCredentials(creds)) {
    return {
      ok: false,
      status: 0,
      message:
        "Missing APCA_API_KEY_ID / APCA_API_SECRET_KEY. Add them to the .env file.",
    };
  }

  const url = buildUrl(creds, host, path, opts.query);
  const retries = opts.retries ?? 3;
  let lastFailure: AlpacaResponse<T> = { ok: false, status: 0, message: "unknown" };

  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: AlpacaResponse<T>;
    let resetAt: number | undefined;

    try {
      const http = await fetch(url, {
        method: opts.method || "GET",
        headers: {
          "APCA-API-KEY-ID": creds.keyId,
          "APCA-API-SECRET-KEY": creds.secretKey,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
      });

      const resetHeader = http.headers.get("x-ratelimit-reset");
      resetAt = resetHeader ? Number(resetHeader) : undefined;

      const text = await http.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }

      if (http.ok) {
        res = { ok: true, status: http.status, data: body as T };
      } else {
        const message = body?.message || (text ? text.slice(0, 300) : `HTTP ${http.status}`);
        res = { ok: false, status: http.status, message };
      }
    } catch (e) {
      res = { ok: false, status: 0, message: (e as Error).message };
    }

    if (res.ok) return res;

    // Rate limiting and transport errors are worth retrying; entitlement and
    // bad-request errors are not, they will fail identically forever.
    const retryable =
      isRateLimited(res.message) ||
      res.status === 429 ||
      res.status === 0 ||
      res.status === 500;
    if (!retryable || attempt >= retries) {
      if (isEntitlementError(res.status, res.message)) {
        throw new FeedNotEntitledError(
          (opts.query?.feed as string) || "sip",
          res.message || "feed not entitled"
        );
      }
      if (res.status === 429 || isRateLimited(res.message)) {
        throw new RateLimitError(resetAt);
      }
      return res;
    }

    const backoff = Math.min(8000, 500 * 2 ** attempt) + Math.random() * 250;
    if (res.status === 429 && resetAt) {
      const waitMs = Math.max(backoff, resetAt * 1000 - Date.now());
      await sleep(Math.min(waitMs, 15000));
    } else {
      await sleep(backoff);
    }
    lastFailure = res;
  }

  return lastFailure;
}

/**
 * Verified shape of GET {data}/v2/stocks/bars.
 * Bar fields: t (ISO timestamp, ET midnight = 04:00Z during EDT), o, h, l, c,
 * v (volume), n (trade count), vw (vwap).
 */
export interface AlpacaBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n: number;
  vw: number;
}

export interface BarsResponse {
  bars: Record<string, AlpacaBar[]>;
  next_page_token?: string | null;
}

/**
 * Fetch daily bars for many symbols, handling the total-data-point cap.
 *
 * The caller supplies the full symbol list; this function splits it into
 * batches whose declared size guarantees the whole window is returned. If a
 * batch still comes back with a next_page_token, the remainder is paged in and
 * merged, so nothing is silently dropped. Batches are fetched concurrently
 * through a bounded pool (see REQUEST_CONCURRENCY).
 */
export async function fetchDailyBars(
  symbols: string[],
  opts: { feed: string; days: number; start: string; end: string }
): Promise<{ bars: Map<string, AlpacaBar[]>; pagesFetched: number }> {
  const merged = new Map<string, AlpacaBar[]>();
  let pagesFetched = 0;

  // The response sorts by symbol then timestamp, so the cap can be satisfied
  // partially and starve later symbols. Requesting the full product up front
  // keeps each batch inside the documented limit.
  const perSymbol = opts.days;
  const maxSymbolsPerCall = Math.max(1, Math.floor(10000 / perSymbol));
  const batches: string[][] = [];
  for (let i = 0; i < symbols.length; i += maxSymbolsPerCall) {
    batches.push(symbols.slice(i, i + maxSymbolsPerCall));
  }

  // Batches are independent, so run them through a bounded pool. Each batch's
  // pages are still fetched in order. Merge happens after all settle, which
  // keeps the shared map free of interleaved writes.
  const perBatch = await mapWithConcurrency(batches, REQUEST_CONCURRENCY, async (batch) => {
    const local = new Map<string, AlpacaBar[]>();
    let pages = 0;
    let pageToken: string | undefined;
    // Bounded so a pathological response cannot spin forever.
    for (let page = 0; page < 10; page++) {
      const payload = await alpacaRequest<BarsResponse>("data", "/v2/stocks/bars", {
        query: {
          symbols: batch.join(","),
          timeframe: "1Day",
          start: opts.start,
          end: opts.end,
          limit: 10000,
          feed: opts.feed,
          adjustment: "all",
          sort: "asc",
          page_token: pageToken,
        },
        retries: 3,
      });
      pages++;

      for (const [sym, bars] of Object.entries(payload.bars || {})) {
        const existing = local.get(sym);
        if (existing) local.set(sym, dedupeBars([...existing, ...bars]));
        else local.set(sym, [...bars]);
      }

      pageToken = payload.next_page_token || undefined;
      if (!pageToken) break;
    }
    return { local, pages };
  });

  for (const { local, pages } of perBatch) {
    pagesFetched += pages;
    for (const [sym, bars] of local) {
      const existing = merged.get(sym);
      if (existing) merged.set(sym, dedupeBars([...existing, ...bars]));
      else merged.set(sym, bars);
    }
  }

  return { bars: merged, pagesFetched };
}

function dedupeBars(bars: AlpacaBar[]): AlpacaBar[] {
  const seen = new Map<string, AlpacaBar>();
  for (const b of bars) seen.set(b.t, b);
  return [...seen.values()].sort((a, b) => a.t.localeCompare(b.t));
}

/**
 * Marking price for a quote: the bid/ask midpoint when both sides exist.
 *
 * Exported because this is the single most consequential pricing decision in
 * the tracker, and it is unit-tested. A real quote on this account showed BALL
 * at ap=63.68 / bp=56.01 -- a 13.7% spread -- where marking at the ask booked a
 * losing long as an +11% winner.
 */
export function midpoint(
  ap: number | undefined,
  bp: number | undefined,
  last?: number
): number | undefined {
  // A zero or negative side is missing, not a real price. Treating ap=0 as
  // valid would halve the mark and invent a loss.
  const validAp = ap !== undefined && ap > 0 ? ap : undefined;
  const validBp = bp !== undefined && bp > 0 ? bp : undefined;
  if (validAp !== undefined && validBp !== undefined) return (validAp + validBp) / 2;
  return validAp ?? validBp ?? last;
}

/**
 * Bid/ask spread as a percentage of the midpoint.
 *
 * Uses the absolute difference: a crossed or inverted quote (bid above ask) is
 * pathological, not a negative spread, and must not slip past the rejection
 * threshold. Returns 0 when a side is missing, matching the previous behaviour
 * for one-sided quotes.
 */
export function spreadPercent(ap: number | undefined, bp: number | undefined): number {
  if (ap === undefined || bp === undefined || ap <= 0 || bp <= 0) return 0;
  return (Math.abs(ap - bp) / ((ap + bp) / 2)) * 100;
}

/**
 * Latest quotes for many symbols. Returns only the symbols Alpaca answered
 * with; an entitlement failure shows up as an empty map, which the caller
 * reports as partial rather than as "no price".
 */
export async function fetchLatestQuotes(
  symbols: string[],
  feed: string
): Promise<Map<string, { price: number; ts: string; spreadPct: number }>> {
  const out = new Map<string, { price: number; ts: string; spreadPct: number }>();
  const batchSize = 200;
  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    const payload = await alpacaRequest<{
      quotes?: Record<string, { ap?: number; bp?: number; p?: number; t: string } | null>;
    }>("data", "/v2/stocks/quotes/latest", {
      query: { symbols: batch.join(","), feed },
      retries: 2,
    });
    for (const [sym, q] of Object.entries(payload.quotes || {})) {
      if (!q) continue;
      const ap = typeof q.ap === "number" ? q.ap : undefined;
      const bp = typeof q.bp === "number" ? q.bp : undefined;
      const last = typeof q.p === "number" ? q.p : undefined;
      const price = midpoint(ap, bp, last);
      if (typeof price === "number" && price > 0) {
        out.set(sym, { price, ts: q.t, spreadPct: spreadPercent(ap, bp) });
      }
    }
  }
  return out;
}

/**
 * Verified response shape of GET {trading}/v2/clock. The field is snake_case
 * `is_open`, not camelCase -- reading it as `isOpen` yields undefined and
 * silently reports the market state as unknown.
 */
export interface MarketClockResponse {
  is_open: boolean;
  next_open: string;
  next_close: string;
  timestamp: string;
}

export interface MarketClock {
  isOpen: boolean;
  nextOpen: string;
  nextClose: string;
  timestamp: string;
}

/**
 * Fetch INTRADAY (1Min) bars for a shortlist of symbols.
 *
 * Kept separate from fetchDailyBars because the two have different economics:
 * a 252-day daily pull costs 503 symbols across 13 requests, whereas intraday
 * needs a short window and only serves the shortlisted subset, at roughly
 * 2,600 bars per symbol.
 */
export async function fetchMinuteBars(
  symbols: string[],
  opts: { feed: string; start: string; end: string }
): Promise<Map<string, AlpacaBar[]>> {
  const merged = new Map<string, AlpacaBar[]>();
  // A 3-day 1Min window is ~2,600 bars per symbol, so 3 symbols fill the
  // 10,000-point cap almost exactly. Larger batches waste requests on paging
  // chains; smaller ones waste requests on mostly-empty pages.
  const batchSize = 3;
  const batches: string[][] = [];
  for (let i = 0; i < symbols.length; i += batchSize) {
    batches.push(symbols.slice(i, i + batchSize));
  }

  // Same bounded pool as the daily pull: the batches are independent.
  const perBatch = await mapWithConcurrency(batches, REQUEST_CONCURRENCY, async (batch) => {
    const local = new Map<string, AlpacaBar[]>();
    let pageToken: string | undefined;
    for (let page = 0; page < 60; page++) {
      const payload = await alpacaRequest<BarsResponse>("data", "/v2/stocks/bars", {
        query: {
          symbols: batch.join(","),
          timeframe: "1Min",
          start: opts.start,
          end: opts.end,
          limit: 10000,
          feed: opts.feed,
          adjustment: "all",
          sort: "asc",
          page_token: pageToken,
        },
        retries: 3,
      });
      for (const [sym, bars] of Object.entries(payload.bars || {})) {
        const existing = local.get(sym);
        local.set(sym, existing ? dedupeBars([...existing, ...bars]) : [...bars]);
      }
      pageToken = payload.next_page_token || undefined;
      if (!pageToken) break;
    }
    return local;
  });

  for (const local of perBatch) {
    for (const [sym, bars] of local) {
      const existing = merged.get(sym);
      merged.set(sym, existing ? dedupeBars([...existing, ...bars]) : bars);
    }
  }
  return merged;
}

/** Clock lives on the TRADING host; the data host returns 404 for /v2/clock. */
export async function fetchClock(): Promise<MarketClock> {
  const raw = await alpacaRequest<MarketClockResponse>("trading", "/v2/clock", {
    retries: 1,
  });
  return {
    isOpen: raw.is_open,
    nextOpen: raw.next_open,
    nextClose: raw.next_close,
    timestamp: raw.timestamp,
  };
}

export interface CalendarDay {
  date: string;
  open: string;
  close: string;
}

/** Calendar is also on the trading host, and only in the ?start=&end= form. */
export async function fetchCalendar(start: string, end: string): Promise<CalendarDay[]> {
  return alpacaRequest<CalendarDay[]>("trading", "/v2/calendar", {
    query: { start, end },
    retries: 1,
  });
}
