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

Keys live in `.env` only, which is gitignored. The secret key is never logged or
returned by any API route; the dashboard shows only the key ID's last four
characters.

```
APCA_API_KEY_ID=...
APCA_API_SECRET_KEY=...
APCA_API_BASE_URL=https://paper-api.alpaca.markets
APCA_DATA_BASE_URL=https://data.alpaca.markets
APCA_PAPER=true
```

## Security

The dashboard and API have no login. They bind to `127.0.0.1` by default, and
the mutating endpoints (`POST /api/scan`, `POST /api/refresh`) reject
cross-origin requests and non-loopback `Host` headers. This also blocks DNS
rebinding and drive-by browser POSTs.

Binding elsewhere requires an explicit opt-in:

```
HOST=0.0.0.0
SWINGMAN_ALLOW_REMOTE=true
```

Only do that behind a reverse proxy that adds authentication. The app still
sends no auth of its own.

## Commands

| Command | Purpose |
|---|---|
| `npm start` | Run the server on :8080 (via tsx) |
| `npm run dev` | Watch mode |
| `npm test` | Unit tests (indicators, intraday, backtest, tracker, server) |
| `npm run typecheck` | Strict typecheck |
| `npm run build` | Compile to `dist/` and copy dashboard assets |
| `npm run start:prod` | Run the compiled build (`node dist/index.js`) |
| `npm run clean` | Remove `dist/` |
| `npm run backtest` | Historical replay + performance/attribution report |
| `npm run universe` | Regenerate the pinned S&P 500 map |
| `npm run backup` | Snapshot the ledger to `~/Documents/TradingBackups/SwingMan/` |
| `npm run restore -- --force` | Restore the newest snapshot (stop the service first) |
| `npm run reset-trades -- --yes` | Archive the live ledger under `~/Documents/TradingBackups/SwingMan/resets/` and start a clean cohort |

## Backups

Runtime state lives in `data/` and is gitignored, so it needs its own backup.
`npm run backup` writes a timestamped zip to
`~/Documents/TradingBackups/SwingMan/` containing the ledger plus a
`manifest.json` with a SHA-256 per file. `.env`, logs, build output and the old
in-repo `data/archive/` folder are excluded.

Override the destination with `SWINGMAN_BACKUP_DIR` (or `--out`) and the
retention count with `SWINGMAN_BACKUP_KEEP` (default 30, newest kept).

```bash
npm run backup
npm run restore -- --snapshot swingman-backup-2026-11-05-061953 --force
```

Omit `--snapshot` to restore the newest backup. The live `data/` directory is
preserved as `data.pre-restore-<timestamp>` before the snapshot is copied in.
Stop the service (and the long-only variant) before restoring.

## Backtest

The live scanner cannot prove an edge on its own — the live ledger is still a
small sample. `src/engine/backtest.ts` replays the **same `evaluate()` the live scan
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

**What it found (3y, SIP, 100 symbols, $100k):** the strategy has **no durable
edge over buy-and-hold**.

- **Aggregate is negative** — net expectancy **−0.034R**, profit factor
  **0.92**, portfolio **−25.29%** vs SPY **+66.83%**. The short side is the drag
  (BUY **+0.039R**, SELL **−0.107R**).
- **Long-only is better but still lags** — dropping shorts gives **+0.043R /
  +45.94%**, still **−20.90%** vs SPY. Walk-forward (train 126 / test 63
  sessions, long-only, net) is **+0.041R** with a 50.1% win rate and profit
  factor **1.11**, while SPY returned **+58.70%** over the test span. The
  long-only lift survives, but it is not an edge over the index.
- **Fitting exits inside walk-forward helps only marginally** — `--fit-levels`
  raises out-of-sample expectancy to **+0.061R** (48.3% win, profit factor
  **1.13**), but it still trails SPY **+57.92%**. The fit usually chooses a
  wide **5-ATR target, 0.75-ATR stop, 15-session hold**, which is a different
  strategy from the shipped 2.5-ATR / 1-ATR / 1–10 session geometry.
- **Excursions explain why** — median MFE is **0.61R** while median MAE is
  **0.67R**: the 2.5-ATR target sits further than most trades ever travel.
  In-sample exit fitting favours a **longer hold (15 sessions)** and a
  **3.5-ATR target / 1.0-ATR stop** (+0.072R), but that is a fitting result,
  not a validated one.
- **Ranking and engine weighting did not reliably help** — expected-R weights
  left the baseline negative (−0.034R), top-3/day ranking was roughly
  break-even (−0.003R), and engine pruning lifted its raw variant (+0.020R)
  without validating out-of-sample.

The portfolio return is path-dependent under the 10-concurrent cap: a different
universe order or a few early winners can move the equity curve a lot while
expectancy stays the same. Read **expectancy, profit factor, and excess vs SPY**
as the stable metrics; treat the compounded return as a noisy illustration.

Treat every variant as a hypothesis to be walk-forwarded, not a win. Fitting
exits inside the walk-forward is now measured (above); the next honest step is
forward paper trading of the fixed rules, not more in-sample fitting.

## Scan filters

Two opt-in filters are wired but **off by default**, because the backtest showed
they do not manufacture edge:

```
SWINGMAN_REGIME_GATE=true          # refuse BUYs below SPY's 200-DMA (and SELLs above)
SWINGMAN_MIN_DOLLAR_VOLUME=20000000 # reject names under this 20-day average turnover
```

The dashboard always shows the regime read (SPY 200-DMA + breadth) regardless.

## Paper variants

> As of 2026-11-09 the main service at `:8080` is the single long-only cohort.
> The separate `:8081` variant has been retired, and its clean ledger was
> promoted into `data/`. The script below remains available if you want to run
> an isolated second cohort again.

A variant runs the same scan and tracker in a **separate data directory and
port**, so it never touches the main cohort. The optional long-only variant:

```bash
./scripts/install-longonly.sh
```

It installs `com.swingman.longonly`, binds `http://127.0.0.1:8081`, stores state
under `data/long-only/`, sets `SWINGMAN_DIRECTIONS=BUY`, and delays its scans so
they do not overlap the main service. The main service is also long-only on
`:8080` (`SWINGMAN_DIRECTIONS=BUY` in `.env`); the short side is disabled. Set
`BUY,SELL` explicitly to re-enable shorts.

The building blocks are environment variables:

```
SWINGMAN_DIRECTIONS=BUY        # BUY (default) or BUY,SELL to re-enable shorts
SWINGMAN_VARIANT=long-only     # label shown in the dashboard header
SWINGMAN_DATA_DIR=...          # isolate the variant's ledger
SWINGMAN_FIRST_SCAN_DELAY_MS=300000
SWINGMAN_SCAN_INTERVAL_MS=14400000
```

Compare variants on net expectancy in R, profit factor, drawdown, and excess vs
SPY — not on win rate alone, and not by changing rules mid-cohort.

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

Install the agent into `~/Library/LaunchAgents` with this checkout's absolute
paths and the current `node` binary:

```bash
./scripts/install-launchd.sh
```

The script fills the placeholders in `launchd/com.swingman.server.plist` and
loads it. To remove it:

```bash
launchctl bootout gui/$(id -u)/com.swingman.server
rm ~/Library/LaunchAgents/com.swingman.server.plist
```

**PowerStation is the authority for on/off.** The agent uses `RunAtLoad=false`,
so launchd does not start SwingMan at login; PowerStation restores its remembered
state and starts the job through launchd when the dashboard says it is on.
`KeepAlive` only restarts a job PowerStation already started, and
`ProcessType=Background` + `ThrottleInterval=10` keep crash restarts cheap.
Start and stop it from <http://127.0.0.1:1111>, not with `launchctl`. Logs land
in `logs/swingman.log` and `logs/swingman.error.log`.

## Layout

```
src/
  auth/alpaca.ts        Alpaca REST client: hosts, headers, feed fallback, paging
  engine/sp500.ts       Generated universe (503 symbols, dated, do not hand-edit)
  engine/signals.ts     Indicators + 5 daily / 3 intraday engines + voting
  engine/intraday.ts    Intraday indicators (AVWAP, volume profile, sweep)
  engine/regime.ts      SPY 200-DMA + breadth market regime
  engine/directions.ts  BUY/SELL allow-list for paper variants
  engine/backtest.ts    Historical replay, metrics, portfolio, attribution
  engine/calendar.ts    America/New_York session and timezone handling
  engine/*.test.ts
  tracker/trades.ts     Trade ledger, dedupe, resolution, summary
  tracker/performance.ts Live closed-trade vs SPY simulation
  scheduler/scan.ts     Background scan job
  scheduler/index.ts    Periodic scheduler
  server/app.ts         HTTP API
  server/security.ts    Origin/Host checks for mutating routes
  server/views/         Dark dashboard
  store.ts              Atomic JSON persistence
scripts/backtest.ts     Backtest CLI
scripts/generate-universe.ts
scripts/copy-assets.mjs Copy dashboard into dist/
scripts/install-launchd.sh
scripts/install-longonly.sh
scripts/backup.mjs      Snapshot data to Documents/TradingBackups/SwingMan
scripts/backup-lib.mjs  Shared backup paths, file walker, README text
scripts/restore-backup.mjs Restore a snapshot with a pre-restore safety copy
scripts/reset-trades.mjs
launchd/                main + long-only launch agents
data/                   candidates.json, trades.json, scans.json (gitignored)
data/trades-archive.json Older resolved trades, kept for lifetime stats
.github/workflows/ci.yml  typecheck + tests + build
```

## Data notes

These behaviours are deliberate and worth knowing:

- **The in-progress session's bar is excluded** from all indicator math, so
  signals cannot flip intraday. The dashboard states the bar date it used.
  Once the session has closed, that day's completed bar is included, so the
  post-close scan refreshes signals and pending entries can fill.
- **Quotes with a bid/ask spread over 5% are rejected**, not mid-pointed.
  Outside regular hours the book is paper-thin (one real ALLE quote was bid
  147.51 / ask 248.60), and a midpoint of that would fabricate a 27% move.
- **A trade cannot resolve on its signal session.** Target and stop levels are
  derived from that close, so its own bar cannot judge them. Once the trade is
  filled at the next open, the entry session's high/low can resolve it.
- **Entries are filled at the next session's open, not the signal close.**
  A signal computed from a completed close is not executable. New trades sit
  as `pending open` until the next completed daily bar supplies its open, which
  is the same entry rule the backtester uses. Trades recorded before this rule
  keep their original signal-close entry and are marked `legacy` internally.
- **Targets and stops are resolved against daily highs/lows, not one quote.**
  A name that tags its target and falls back between scans still resolves. When
  one bar spans both levels the stop wins, matching the backtester's pessimistic
  assumption.
- **Live P&L is shown gross and net.** Net P&L deducts `SWINGMAN_COST_BPS`
  (default 5bps) plus `SWINGMAN_SLIPPAGE_BPS` on each side (default 5bps), the
  same model the backtest uses. Alpaca is commission-free, but regulatory fees
  and the spread are real. **Taxes and STT are not modeled**: STT applies to
  Indian securities, not US equities via Alpaca, and capital-gains tax is
  personal and after-tax.
- **The dashboard compares closed live trades to SPY** over the same window,
  using a 1%-risk / max-10-position simulation. Open positions are excluded.
- **Resolved trades are archived, not deleted.** Once the hot ledger exceeds
  `SWINGMAN_MAX_TRADES` (default 5000) resolved rows, the oldest move to
  `trades-archive.json`; summary and the engine scorecard still read the full
  lifetime record. `npm run reset-trades -- --yes` archives the whole ledger to
  `~/Documents/TradingBackups/SwingMan/resets/<timestamp>/` for a clean
  out-of-sample cohort.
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
