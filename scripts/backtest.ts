/**
 * Historical backtest CLI.
 *
 *   npm run backtest -- --symbols 100 --years 3
 *
 * Fetches daily bars for a slice of the S&P 500 plus SPY, replays the live
 * signal logic over every session (see src/engine/backtest.ts), then reports:
 *
 *   1. a variant sweep, so each filter's marginal effect is visible rather
 *      than asserted;
 *   2. the full performance and portfolio (equity/drawdown) report for the
 *      baseline;
 *   3. per-engine, per-direction and per-confidence attribution.
 *
 * Costs are charged in every variant except "raw", which exists only to show
 * how much of the gross edge friction removes.
 */
import {
  fetchDailyBars,
  hasCredentials,
  loadCredentials,
  type AlpacaBar,
} from "../src/auth/alpaca.js";
import { SP500 } from "../src/engine/sp500.js";
import { toCandles, type Candle } from "../src/engine/signals.js";
import {
  runBacktest,
  summarizeTrades,
  simulatePortfolio,
  attribute,
  byEngine,
  byDirection,
  byConfidence,
  excursionStats,
  fitExits,
  walkForward,
  DEFAULT_BACKTEST_CONFIG,
  type BacktestConfig,
  type BacktestTrade,
} from "../src/engine/backtest.js";
import { etDate, startDateForSessions } from "../src/engine/calendar.js";

function arg(name: string, fallback: number): number {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split("=")[1]) : fallback;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}
function strArg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=")[1] : fallback;
}

const num = (n: number, d = 2): string => n.toFixed(d);
const pct = (n: number | null): string => (n === null ? "—" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`);
const r = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(3)}R`;

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => (row[i] ?? "").length))
  );
  const line = (cells: string[]) =>
    cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  return [line(headers), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}

async function fetchCandles(symbols: string[], feed: string, start: string, end: string, days: number) {
  const { bars } = await fetchDailyBars(symbols, { feed, days, start, end });
  const out = new Map<string, Candle[]>();
  for (const [sym, raw] of bars) out.set(sym, toCandles(raw));
  return out;
}

interface Variant {
  name: string;
  config: Partial<BacktestConfig>;
}

async function main() {
  const creds = loadCredentials();
  if (!hasCredentials(creds)) throw new Error("Missing Alpaca credentials in .env");

  const feed = strArg("feed", "sip");
  const symbolCount = arg("symbols", 100);
  const years = arg("years", 3);
  const sessions = Math.round(years * 252);
  const start = startDateForSessions(sessions);
  const end = etDate();

  const costBps = arg("cost-bps", DEFAULT_BACKTEST_CONFIG.costBps);
  const slippageBps = arg("slippage-bps", DEFAULT_BACKTEST_CONFIG.slippageBps);
  const risk = arg("risk", DEFAULT_BACKTEST_CONFIG.riskPerTradePct);
  const maxConcurrent = arg("max-concurrent", DEFAULT_BACKTEST_CONFIG.maxConcurrentPositions);
  const liquidity = arg("liquidity", 20_000_000);
  const rsBars = arg("rs", 60);
  const breakeven = arg("breakeven", 1);
  const rankPerDay = arg("rank", 3);
  const equity = arg("equity", 100_000);

  // Deterministic slice so runs are comparable: every Nth name across the index.
  const step = Math.max(1, Math.floor(SP500.length / symbolCount));
  const universe = SP500.filter((_, i) => i % step === 0).slice(0, symbolCount);

  console.log(`Backtest: ${universe.length} symbols, ${years}y from ${start} to ${end}, feed ${feed}`);
  console.log(`Costs: ${costBps}bps round-trip + ${slippageBps}bps/side slippage\n`);

  const bars = await fetchCandles(universe.map((c) => c.symbol), feed, start, end, sessions);
  const spy = (await fetchCandles(["SPY"], feed, start, end, sessions)).get("SPY") ?? [];

  const costs = { costBps, slippageBps, riskPerTradePct: risk, maxConcurrentPositions: maxConcurrent };

  // Engine weights for the two selection experiments. Derived from the baseline
  // attribution (in-sample on purpose: the point is to see whether weighting
  // moves the sign at all; walk-forward is the follow-up before trusting it).
  const PRUNED = {
    EMA_RSI_DIVERGENCE: 0,
    BOLLINGER_BREAKOUT: 0,
    MACD_CROSS: 0,
    VOLUME_MOMENTUM: 1,
    RSI_REVERSAL: 1,
  };
  const EXPECTANCY_WEIGHTED = {
    EMA_RSI_DIVERGENCE: 0.5,
    BOLLINGER_BREAKOUT: 0.5,
    MACD_CROSS: 0.5,
    VOLUME_MOMENTUM: 1,
    RSI_REVERSAL: 2,
  };
  const rankName = `net + long-only + rank(${rankPerDay}/day)`;

  const variants: Variant[] = [
    { name: "raw (no costs)", config: { ...costs, costBps: 0, slippageBps: 0 } },
    { name: "net", config: { ...costs } },
    { name: "net + regime", config: { ...costs, regimeGate: true } },
    { name: `net + RS(${rsBars})`, config: { ...costs, relativeStrengthBars: rsBars } },
    { name: `net + liquidity`, config: { ...costs, minDollarVolume: liquidity } },
    { name: `net + breakeven(${breakeven}R)`, config: { ...costs, breakevenAtR: breakeven } },
    { name: "net + long-only", config: { ...costs, directions: ["BUY"] } },
    { name: "net + pruned engines", config: { ...costs, weights: PRUNED } },
    { name: "net + expectancy weights", config: { ...costs, weights: EXPECTANCY_WEIGHTED } },
    {
      name: rankName,
      config: {
        ...costs,
        directions: ["BUY"],
        maxNewPerDay: rankPerDay,
        maxOpenPositions: maxConcurrent,
        minAgreeCount: 2,
      },
    },
  ];

  const results = new Map<string, BacktestTrade[]>();
  const rows: string[][] = [];
  for (const v of variants) {
    const trades = runBacktest(bars, v.config, spy);
    results.set(v.name, trades);
    const s = summarizeTrades(trades);
    const p = simulatePortfolio(trades, { startingEquity: equity, riskPerTradePct: risk, maxConcurrentPositions: maxConcurrent }, spy);
    rows.push([
      v.name,
      String(s.trades),
      `${s.winRate.toFixed(1)}%`,
      r(s.expectancyR),
      pct(s.expectancyPct),
      pct(p.totalReturnPct),
      pct(-p.maxDrawdownPct),
      pct(p.excessReturnPct),
    ]);
  }

  console.log("=== Variant sweep (R is risk-adjusted; equity starts at $" + equity.toLocaleString() + ") ===");
  console.log(table(
    ["variant", "trades", "win%", "expectancy", "avg%", "equity ret", "max DD", "vs SPY"],
    rows
  ));

  const baseline = results.get("net") ?? [];
  const s = summarizeTrades(baseline);
  const p = simulatePortfolio(baseline, { startingEquity: equity, riskPerTradePct: risk, maxConcurrentPositions: maxConcurrent }, spy);

  console.log("\n=== Baseline detail (net) ===");
  console.log(table(
    ["metric", "value"],
    [
      ["trades", String(s.trades)],
      ["win rate", `${s.winRate.toFixed(1)}%`],
      ["expectancy", r(s.expectancyR)],
      ["expectancy %", pct(s.expectancyPct)],
      ["avg winner", pct(s.avgWinnerPct)],
      ["avg loser", pct(s.avgLoserPct)],
      ["profit factor", s.profitFactor === null ? "—" : num(s.profitFactor)],
      ["avg hold", `${num(s.avgHoldSessions, 1)} sessions`],
      ["outcomes", `target ${s.byOutcome.target} / stop ${s.byOutcome.stop} / expired ${s.byOutcome.expired}`],
      ["portfolio return", pct(p.totalReturnPct)],
      ["max drawdown", pct(-p.maxDrawdownPct)],
      ["SPY buy&hold", pct(p.benchmarkReturnPct)],
      ["excess vs SPY", pct(p.excessReturnPct)],
      ["taken / skipped (concurrency)", `${p.taken} / ${p.skippedConcurrent}`],
    ]
  ));

  const attributionRows = (trades: BacktestTrade[]) =>
    attribute(trades, byEngine).map((a) => [a.key, String(a.trades), `${a.winRate.toFixed(1)}%`, r(a.expectancyR), pct(a.expectancyPct)]);

  console.log("\n=== Attribution by engine (net) ===");
  console.log(table(["engine", "trades", "win%", "expectancy", "avg%"], attributionRows(baseline)));

  console.log("\n=== By direction ===");
  console.log(table(["direction", "trades", "win%", "expectancy", "avg%"],
    attribute(baseline, byDirection).map((a) => [a.key, String(a.trades), `${a.winRate.toFixed(1)}%`, r(a.expectancyR), pct(a.expectancyPct)])));

  console.log("\n=== By confidence ===");
  console.log(table(["confidence", "trades", "win%", "expectancy", "avg%"],
    attribute(baseline, byConfidence).map((a) => [a.key, String(a.trades), `${a.winRate.toFixed(1)}%`, r(a.expectancyR), pct(a.expectancyPct)])));

  const focus = results.get(rankName);
  if (focus) {
    const fs = summarizeTrades(focus);
    console.log(`\n=== Focus: ${rankName} ===`);
    console.log(table(["metric", "value"], [
      ["trades", String(fs.trades)],
      ["win rate", `${fs.winRate.toFixed(1)}%`],
      ["expectancy", r(fs.expectancyR)],
      ["expectancy %", pct(fs.expectancyPct)],
      ["profit factor", fs.profitFactor === null ? "—" : num(fs.profitFactor)],
      ["outcomes", `target ${fs.byOutcome.target} / stop ${fs.byOutcome.stop} / expired ${fs.byOutcome.expired}`],
    ]));
    console.log("\n=== Focus attribution by engine ===");
    console.log(table(["engine", "trades", "win%", "expectancy", "avg%"], attributionRows(focus)));
  }

  if (flag("fit-exits")) {
    const ex = excursionStats(baseline);
    const exRow = (label: string, s: typeof ex.mfeR) =>
      [label, num(s.mean), num(s.p10), num(s.p25), num(s.p50), num(s.p75), num(s.p90)];
    console.log("\n=== Excursions in R (net baseline): how far trades ran ===");
    console.log(table(["metric", "mean", "p10", "p25", "p50", "p75", "p90"], [
      exRow("MFE", ex.mfeR),
      exRow("MAE", ex.maeR),
    ]));

    const fits = fitExits(bars, spy, { ...costs, directions: ["BUY"] }, {
      targetAtrs: [2, 2.5, 3.5],
      minRiskAtrs: [1, 1.5],
      holdSessions: [5, 10, 15],
    });
    console.log("\n=== Exit fit (long-only, IN-SAMPLE, best by expectancy) ===");
    console.log(table(["target", "stop", "hold", "trades", "win%", "exp", "totalR", "MAE p50", "MFE p50"],
      fits.slice(0, 10).map((f) => [
        `${num(f.targetAtr, 2)}ATR`,
        `${num(f.minRiskAtr, 2)}ATR`,
        String(f.maxHoldSessions),
        String(f.trades),
        `${f.winRate.toFixed(1)}%`,
        r(f.expectancyR),
        r(f.totalR),
        num(f.maeP50),
        num(f.mfeP50),
      ])));
  }

  if (flag("walk-forward")) {
    const trainSessions = arg("train", 126);
    const testSessions = arg("test", 63);
    console.log(`\n=== Walk-forward (train ${trainSessions} / test ${testSessions} sessions, long-only, net) ===`);
    const wf = walkForward(bars, spy, {
      trainSessions,
      testSessions,
      base: { ...costs, directions: ["BUY"] },
      fitLevels: flag("fit-levels"),
    });
    console.log(table(
      ["train", "test", "trainN", "testN", "test exp", "levels"],
      wf.folds.map((f) => [
        `${f.trainStart}..${f.trainEnd}`,
        `${f.testStart}..${f.testEnd}`,
        String(f.trainTrades),
        String(f.testTrades),
        r(f.testExpectancyR),
        f.targetAtr === null ? "default" : `${f.targetAtr}t/${f.minRiskAtr}s/${f.maxHoldSessions}h`,
      ])
    ));
    const oos = wf.summary;
    console.log("\n=== Walk-forward OUT-OF-SAMPLE summary ===");
    console.log(table(["metric", "value"], [
      ["trades", String(oos.trades)],
      ["win rate", `${oos.winRate.toFixed(1)}%`],
      ["expectancy", r(oos.expectancyR)],
      ["expectancy %", pct(oos.expectancyPct)],
      ["profit factor", oos.profitFactor === null ? "—" : num(oos.profitFactor)],
      ["SPY over test span", pct(wf.benchmarkReturnPct)],
    ]));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
