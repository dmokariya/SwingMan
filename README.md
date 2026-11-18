# SwingMan — An S&P 500 scanner that disproved its own edge in six weeks

> Eight signal engines, a live paper ledger and a walk-forward backtest, built to answer one question: whether any of this beats buy-and-hold.

**Status:** Closed — hypothesis disproven (2026-11). The code is kept as a working harness, not a trading system.

## The problem

A daily-bar swing system on large-cap US equities is an easy thing to believe in. The charts are clean, the indicators are textbook, and any six-month sample contains enough winners to look like skill. What the sample does not contain is the counterfactual: the same capital left in an index fund, the cost of every round trip, the gap that jumped the stop, and the trades that never travelled far enough to reach the target the rules asked for.

The question worth paying for was narrow. Not "can I generate signals" — that is a weekend of work — but "do these signals survive costs, gaps and an honest out-of-sample split, and do they beat the index". Answering it badly is expensive in a different currency: a year of capital allocated to a method whose only evidence is a memory of the winners.

## What it is

SwingMan scans the S&P 500 through Alpaca, runs eight independent signal engines over daily and intraday bars, resolves them into a BUY or SELL candidate, and tracks every suggestion as a trade so the app grades its own accuracy over time. The dashboard turns the state into a plain read: what the last scan did, what the market backdrop is, how the book is doing.

The answer, from a three-year replay over 100 symbols at $100k using the shipped rules:

- Net expectancy **−0.034R**, profit factor **0.92**, portfolio **−25.29%** against SPY's **+66.83%**. The short side was the drag.
- Long-only improved expectancy to **+0.043R**, and still trailed SPY by roughly 21 points. Walk-forward kept the same shape: **+0.041R**, 50.1% win rate, profit factor **1.11**, while SPY returned **+58.70%** over the test span.
- Fitting exits inside the walk-forward raised out-of-sample expectancy to **+0.061R** and chose a different strategy geometry — a fitting result, not a validated one.
- Median maximum favourable excursion was **0.61R** against a median adverse excursion of **0.67R**, which explains the rest: most trades never travelled to the 2.5-ATR target.

The finding is not that technical signals contain no information. It is that a daily-bar, fixed-target swing system on large-cap US equities gives up more to costs, gaps and the equity risk premium than its timing adds.

It is a research instrument, not a trading bot. No order-placement code exists in the repository; the tracker prices hypothetical entries and exits against market data.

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
- **`tracker/trades.ts`** owns the ledger: one unresolved position per ticker per direction, provisional entries until the next open, direction-aware P&L, a 5% maximum mark spread, and archiving of resolved rows.
- **`tracker/performance.ts`** simulates the same closed trades in SPY so "did this beat the index" is answerable from live data, not only from the backtest.
- **`engine/backtest.ts`** replays `evaluate()` with next-open entries, costs and slippage, stop-before-target on a spanning bar, a concurrency cap, filter sweeps, per-engine and per-direction attribution, exit fitting and rolling walk-forward.
- **`src/store.ts`** is atomic JSON persistence; `scripts/backup.mjs` zips `data/` with a SHA-256 manifest outside the repo.

## Engineering log

**2026-10-02 — The scanner**
- Initial S&P 500 scanner on Alpaca with five daily engines, a voting layer and a tracked-trade ledger.
- Established the pattern the project kept: every resolved candidate becomes a trade row, so the app cannot show only its winners.

**2026-10-09 — The research harness**
- Added the backtest and walk-forward path, engine weights, regime filters and a tabbed dashboard.
- Made the live scanner and the backtest share one `evaluate()`, so a research result describes the shipped rules rather than a parallel implementation.

**2026-10-19 → 2026-10-27 — Realism fixes**
- Reworked live tracking so entries fill at the next session's open and pending trades resolve correctly; hardened the API and the production build.
- Added net P&L, a live-versus-SPY comparison, a ledger reset tool and a long-only variant.
- Included the completed session bar after the close so pending entries could fill, and re-priced exit levels when the intraday vote flipped direction.

**2026-11-05 → 2026-11-09 — Operations and consolidation**
- Added local backup and restore with per-file checksums and made long-only the default.
- Collapsed the live cohort into the long-only service and retired the second port.
- Made PowerStation the on/off authority so launchd no longer starts the service at login.

## Hard problems and how I solved them

- **Entries that could not have been filled.** A signal computed from a completed close was being booked at that close, which is not an executable price. Entries now wait as `pending open` and fill at the next session's open; if that open is already through the stop or target, the trade is priced at the open. Once the session closed, its completed bar is included so pending entries can actually fill.
- **A single wide quote inventing a 27% move.** Outside regular hours the book can be nearly empty — one real quote showed a 13.7% spread, and marking at the ask turned a losing long into an apparent winner. The tracker marks at the midpoint only when both sides exist and are positive, rejects quotes wider than 5%, and unit-tests the spread maths including inverted quotes.
- **Order flow that did not exist.** The obvious third intraday engine is cumulative volume delta, but Alpaca's equity trade payload carries no aggressor side. An uptick/downtick approximation would have presented an inference as exchange-reported flow, so the engine was omitted and the reason recorded in the source.
- **A ledger that inflates itself.** Re-logging the same ticker every scan turned one idea into dozens of duplicate rows and distorted every aggregate. The ledger keeps one unresolved position per ticker per direction, and a new entry on a name already in the book is treated as a reversal rather than a second position.

## What it cost and what it returned

- **Money:** nothing at risk. The account is paper, the market data is on the free paper feed, and no paid research or data service was bought.
- **Time:** 2026-10-02 → 2026-11-09, across nine commits.
- **Revenue:** none. That was never the point.
- **What it returns:** a definitive answer, at zero market risk, that this rule set does not beat buy-and-hold after costs. The index does not hedge, does not stop out, and does not need a dashboard.
- **Unknown:** whether a point-in-time universe, a different holding period or a different market would change the answer. The replay used today's S&P 500 applied backwards, so the negative result is trustworthy in direction and the exact size is not.

## What I would do differently

- Fix survivorship bias before drawing any further conclusion. A point-in-time constituent list is the difference between a test and a demonstration.
- Test the long-only variant on a genuinely untouched forward window instead of fitting more exits to the same years.
- Model slippage by size and volatility rather than a flat per-side estimate, which understates the drag on a high-turnover system.
- Keep the harness and delete the dashboard. The backtest is the part with value, and the interface kept inviting another variant instead of settling the question.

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
