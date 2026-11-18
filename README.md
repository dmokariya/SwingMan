# SwingMan — An S&P 500 scanner that proved itself wrong

> Eight signal engines, a live paper ledger and a walk-forward backtest, built to answer one question: does any of this beat buy-and-hold?

**Status:** Closed — hypothesis disproven (2026-11).

## What it is

SwingMan scans the S&P 500 through Alpaca, runs eight independent signal engines over daily and intraday bars, resolves them into a BUY or SELL candidate, and tracks every suggestion as a trade so the app can grade its own accuracy over time. The dashboard turns the resulting state into a plain-language read: what the last scan did, what the market backdrop is, how the book is doing.

It is a research instrument, not a trading bot. No order-placement code exists in the repository; the tracker prices hypothetical entries and exits against market data.

## Why I built it

A scanner is easy to make look clever: show the winners, hide the losers, keep changing the rules. I wanted the opposite — a fixed rule set, a ledger written before outcomes were known, and a backtest that applies the same code path as the live scan. The project's real question was not "can I generate signals" but "do these signals survive costs, gaps and an honest out-of-sample split".

That question now has an answer, and it is no, which is why the status is closed rather than maintained.

## How it works

```
Alpaca (bars, quotes) ──> engine/signals.ts ──> tracker/trades.ts ──> server/views (dashboard)
                              │                        │
                              ├── engine/intraday.ts   └── tracker/performance.ts (vs SPY)
                              ├── engine/regime.ts
                              └── engine/backtest.ts ──> walk-forward, attribution, exits
```

- **`engine/signals.ts`** contains the indicators, five daily engines (EMA/RSI divergence, RSI reversal, Bollinger breakout, MACD cross, volume momentum) and the voting layer. **`engine/intraday.ts`** adds three intraday engines — liquidity sweep, volume profile and anchored VWAP — computed from one-minute bars.
- **`engine/regime.ts`** derives the market backdrop from SPY's 200-session average and the share of scanned symbols above their own 50-session average. The gate is off by default because the backtest showed it did not turn a negative expectancy positive.
- **`tracker/trades.ts`** owns the ledger: one unresolved position per ticker per direction, provisional entries until the next open, direction-aware P&L, 5% maximum mark spread, and archiving of resolved rows.
- **`tracker/performance.ts`** simulates the same closed trades in SPY so "did this beat the index" is answerable from live data, not only from the backtest.
- **`engine/backtest.ts`** replays `evaluate()` with next-open entries, costs and slippage, stop-before-target on a spanning bar, a concurrency cap, filter sweeps, per-engine/per-direction attribution, exit fitting and rolling walk-forward.
- **`src/store.ts`** is atomic JSON persistence; `scripts/backup.mjs` zips `data/` with a SHA-256 manifest outside the repo.

## What it proved

A three-year replay over 100 symbols at $100k, using the same rules the live scanner runs, produced no durable edge over buy-and-hold:

- Net expectancy was **−0.034R** with a profit factor of **0.92**, and the portfolio trailed SPY by a wide margin. The short side was the drag.
- Dropping shorts improved expectancy to **+0.043R**, but long-only still lagged SPY. Walk-forward confirmed the same shape: a small positive expectancy that does not beat the index.
- Fitting exits inside the walk-forward raised out-of-sample expectancy only marginally, and chose a different strategy geometry (wider target, longer hold) than the shipped rules — a fitting result, not a validated one.
- Median maximum favourable excursion was below the shipped target distance, which explains why: most trades never travelled far enough to hit the target the rules asked for.

The lesson is not that technical signals contain no information. It is that a daily-bar, fixed-target swing system on large-cap US equities gives up more to costs, gaps and the equity risk premium than its timing adds.

## Engineering log

**2026-10-02 — The scanner**
- Initial S&P 500 scanner on Alpaca with five daily engines, a voting layer and a tracked-trade ledger.
- Established the pattern the project kept: every resolved candidate becomes a trade row, so the app cannot show only its winners.

**2026-10-09 — The research harness**
- Added the backtest and walk-forward research path, engine weights, regime filters and a tabbed dashboard.
- Made the live scanner and the backtest share one `evaluate()` so a research result describes the shipped rules.

**2026-10-19 → 2026-10-27 — Realism fixes**
- Reworked live tracking so entries fill at the next session's open and pending trades resolve correctly; hardened the API and the production build.
- Added net P&L, a live-versus-SPY comparison, a ledger reset tool and a long-only variant.
- Included the completed session bar after the close so pending entries could fill, and re-priced exit levels when the intraday vote flipped direction.

**2026-11-05 → 2026-11-09 — Operations and consolidation**
- Added local backup/restore with per-file checksums and made long-only the default.
- Collapsed the live cohort into the long-only service and retired the second port.
- Made PowerStation the on/off authority so launchd no longer starts the service at login.

## Hard problems and how I solved them

- **Entries that could not have been filled.** A signal computed from a completed close was being booked at that close, which is not an executable price. Entries now wait as `pending open` and fill at the next session's open; if that open is already through the stop or target, the trade is priced at the open. Once the session closed, its completed bar is included so pending entries can actually fill.
- **A single wide quote inventing a 27% move.** Outside regular hours the book can be nearly empty — one real quote showed a 13.7% spread, and marking at the ask turned a losing long into an apparent winner. The tracker marks at the midpoint only when both sides exist and are positive, rejects quotes wider than 5%, and unit-tests the spread maths including inverted quotes.
- **Order flow that did not exist.** The obvious third intraday engine is cumulative volume delta, but Alpaca's equity trade payload carries no aggressor side. An uptick/downtick approximation would have presented an inference as exchange-reported flow, so the engine was omitted and the reason recorded in the source.
- **A ledger that inflates itself.** Re-logging the same ticker every scan turned one idea into dozens of duplicate rows and distorted every aggregate. The ledger now keeps one unresolved position per ticker per direction, and a new entry on a name already in the book is treated as a reversal rather than a second position.

## What I would do next

- Fix the survivorship bias first: a point-in-time constituent list, not today's S&P 500 applied backwards.
- Test the long-only result on a genuinely untouched forward window before drawing any further conclusion from it.
- Model slippage by size and volatility instead of a flat per-side estimate.
- Keep the harness and delete the dashboard if it is not being read; the backtest is the part with value.

## Stack

TypeScript, Node.js 22, Express 4, Alpaca REST APIs, dotenv, tsx, `node:test`, launchd, static dashboard assets served by Express.

## Running it

```bash
npm install
cp .env.example .env     # APCA_API_KEY_ID, APCA_API_SECRET_KEY
npm start                # http://localhost:8080
```

The example environment points at `https://paper-api.alpaca.markets` with `APCA_PAPER=true`. Other variables that shape behaviour: `HOST`, `PORT`, `SWINGMAN_ALLOW_REMOTE`, `SWINGMAN_DIRECTIONS`, `SWINGMAN_DATA_DIR`, `SWINGMAN_COST_BPS`, `SWINGMAN_SLIPPAGE_BPS`, `SWINGMAN_REGIME_GATE`, `SWINGMAN_MIN_DOLLAR_VOLUME`, `SWINGMAN_BACKUP_DIR`, `SWINGMAN_BACKUP_KEEP`.

```bash
npm run typecheck
npm test
npm run build
npm run backtest -- --symbols 100 --years 3
npm run backup
npm run restore -- --force
```

> The app has no login. It binds to loopback and rejects cross-origin mutations; binding elsewhere requires `SWINGMAN_ALLOW_REMOTE=true` and a reverse proxy with authentication.

Built with AI-assisted development under my direction.
