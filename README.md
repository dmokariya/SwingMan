# SwingMan

Swing-trade candidate scanner for US equities. Scans the S&P 500 against Alpaca,
runs eight independent signal engines (five daily, three intraday), and tracks
every suggestion as a trade so the app judges its own accuracy over time.

Runs at **http://localhost:8080**.

## Setup

```bash
npm install
cp .env.example .env    # then paste your Alpaca keys
npm start
```

Keys live in `.env` only, which is gitignored. They are never logged and never
returned by any API route.

```
APCA_API_KEY_ID=...
APCA_API_SECRET_KEY=...
APCA_API_BASE_URL=https://paper-api.alpaca.markets
APCA_DATA_BASE_URL=https://data.alpaca.markets
APCA_PAPER=true
```

## Commands

| Command | Purpose |
|---|---|
| `npm start` | Run the server on :8080 |
| `npm run dev` | Watch mode |
| `npm test` | Unit tests (indicators, intraday, backtest) |
| `npm run typecheck` | Strict typecheck |
| `npm run backtest` | Historical replay + performance/attribution report |
| `npm run universe` | Regenerate the pinned S&P 500 map |

## Backtest

The live scanner cannot prove an edge on its own — nine resolved trades is not a
sample. `src/engine/backtest.ts` replays the **same `evaluate()` the live scan
uses** over years of daily bars and reports risk-adjusted results.

```bash
npm run backtest -- --symbols 100 --years 3
```

Realism the harness enforces: entry at the **next session's open** (never the
signal close), a round-trip **cost + per-side slippage** charge, **stop before
target** when one bar spans both levels, and one position per symbol at a time.

It prints a **filter sweep** (raw / net / +regime / +relative-strength /
+liquidity / +breakeven) so each filter's marginal effect is measured, then a
baseline report (expectancy in R, profit factor, equity curve, max drawdown,
SPY buy-and-hold) and **per-engine / per-direction / per-confidence attribution**.

Useful flags: `--liquidity=20000000`, `--rs=60`, `--breakeven=1`,
`--cost-bps=5`, `--slippage-bps=5`, `--risk=1`, `--fit-exits`, `--walk-forward`
(`--fit-levels`, `--train`, `--test`).

**What it found (3y, SIP):** the strategy has **no durable edge**.

- **Aggregate is negative** — net expectancy **−0.014R**, portfolio **−12.9%**
  vs SPY **+70.7%**. The entire loss is the **short side** (BUY **+0.05R**,
  SELL **−0.08R**).
- **Long-only is the one real lever** — dropping shorts gives **+0.051R /
  +72.6%**, i.e. index-like. But **walk-forward (train 126 / test 63 sessions,
  strictly out-of-sample) collapses it to +0.005R** with a 48% win rate and
  profit factor 1.01. So the long-only lift is mostly in-sample.
- **Excursions explain why** — median MFE is only **0.60R** while median MAE is
  **0.66R**: the 2.5-ATR target sits further than most trades ever travel. Exit
  fitting favours a **longer hold (15 sessions)** in-sample, but that is a
  fitting result, not a validated one.
- **Ranking and engine weighting/pruning did not help** — expected-R weights,
  top-3/day ranking, and dropping "bad" engines all left expectancy ≤ 0.

Treat every variant as a hypothesis to be walk-forwarded, not a win. The next
honest step is fitting exits *inside* the walk-forward (`--fit-levels`) and
testing whether a longer hold transfers out-of-sample.

## Scan filters

Two opt-in filters are wired but **off by default**, because the backtest showed
they do not manufacture edge:

```
SWINGMAN_REGIME_GATE=true          # refuse BUYs below SPY's 200-DMA (and SELLs above)
SWINGMAN_MIN_DOLLAR_VOLUME=20000000 # reject names under this 20-day average turnover
```

The dashboard always shows the regime read (SPY 200-DMA + breadth) regardless.

## Dashboard tabs

The dark dashboard (`http://localhost:8080`) has three tabs:

- **Today** — a plain-language read of the last scan, the market backdrop, how
  the book is doing, and what to expect. Generated server-side from live state
  (`src/server/narrative.ts`) so it cannot drift from the numbers, alongside the
  per-engine scorecard over resolved live trades.
- **Live** — the working view: candidates, tracked trades, scan history.
- **Everything** — every category the app holds in one place (summary, regime,
  scorecard, all candidates, all trades, all scans) plus the raw `/api/state`.

## Keeping it alive (macOS launchd)

Install the agent into `~/Library/LaunchAgents` so it survives reboots, then
bootstrap it:

```bash
cp launchd/com.swingman.server.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.swingman.server.plist
```

To stop and remove it:

```bash
launchctl bootout gui/$(id -u)/com.swingman.server
rm ~/Library/LaunchAgents/com.swingman.server.plist
```

`RunAtLoad` starts it at boot; `KeepAlive` restarts it on crash. Loading the
plist straight from the repo path (the old instructions) only lasts until the
next reboot. Logs land in `logs/swingman.log` and `logs/swingman.error.log`.

## Layout

```
src/
  auth/alpaca.ts        Alpaca REST client: hosts, headers, feed fallback, paging
  engine/sp500.ts       Generated universe (503 symbols, dated, do not hand-edit)
  engine/signals.ts     Indicators + 5 daily / 3 intraday engines + voting
  engine/intraday.ts    Intraday indicators (AVWAP, volume profile, sweep)
  engine/regime.ts      SPY 200-DMA + breadth market regime
  engine/backtest.ts    Historical replay, metrics, portfolio, attribution
  engine/calendar.ts    America/New_York session and timezone handling
  engine/*.test.ts
  tracker/trades.ts     Trade ledger, dedupe, resolution, summary
  scheduler/scan.ts     Background scan job
  scheduler/index.ts    Periodic scheduler
  server/app.ts         HTTP API
  server/views/         Dark dashboard
  store.ts              Atomic JSON persistence
scripts/backtest.ts     Backtest CLI
scripts/generate-universe.ts
data/                   candidates.json, trades.json, scans.json (gitignored)
.github/workflows/ci.yml  typecheck + tests + build
```

## Data notes

These behaviours are deliberate and worth knowing:

- **The in-progress session's bar is excluded** from all indicator math, so
  signals cannot flip intraday. The dashboard states the bar date it used.
- **Quotes with a bid/ask spread over 5% are rejected**, not mid-pointed.
  Outside regular hours the book is paper-thin (one real ALLE quote was bid
  147.51 / ask 248.60), and a midpoint of that would fabricate a 27% move.
- **A trade cannot resolve on its own entry session.** Target and stop levels
  are derived from the prior close, so the same session's quote cannot judge them.
- **The stop sits beyond the recent 5-bar structure, with risk bounded to
  between one ATR and the target.** A 20-bar swing extreme is a poor stop on a
  short after a decline: it pushed risk to 3-16 ATR and reward/risk down to
  0.16x. Bounding the risk keeps reward/risk at or above 1.0x by construction;
  the `filtered` screen below remains as a guard for pathological data.
- **Signals below 1.0x reward/risk are marked `filtered` and never tracked.**
  They stay visible and labelled, so the screen is never hidden.
- **Hold time is the 2.5-ATR target divided by the median daily move**, clamped
  to 1-10 sessions. A previous form divided the constant 1.5 by a fractional
  move and always clamped to 10.
- **Bars are requested with `adjustment=all`**, so splits and dividends are
  already reflected and a corporate action cannot fake a breakout. The 10%-of-
  price ATR ceiling is a second guard against a single distorted bar.

Conflicts (an exact BUY/SELL tie) are never tracked: with no agreed direction
there is nothing to follow.
