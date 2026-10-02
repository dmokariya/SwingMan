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
| `npm test` | Indicator + P&L unit tests |
| `npm run typecheck` | Strict typecheck |
| `npm run universe` | Regenerate the pinned S&P 500 map |

## Keeping it alive (macOS launchd)

```bash
launchctl load   ~/Documents/GitHub/SwingMan/launchd/com.swingman.server.plist
launchctl unload ~/Documents/GitHub/SwingMan/launchd/com.swingman.server.plist
```

`RunAtLoad` starts it at boot; `KeepAlive` restarts it on crash. Logs land in
`logs/swingman.log` and `logs/swingman.error.log`.

## Layout

```
src/
  auth/alpaca.ts        Alpaca REST client: hosts, headers, feed fallback, paging
  engine/sp500.ts       Generated universe (503 symbols, dated, do not hand-edit)
  engine/signals.ts     Indicators + 5 daily / 3 intraday engines + voting
  engine/calendar.ts    America/New_York session and timezone handling
  engine/signals.test.ts
  tracker/trades.ts     Trade ledger, dedupe, resolution, summary
  scheduler/scan.ts     Background scan job
  scheduler/index.ts    Periodic scheduler
  server/app.ts         HTTP API
  server/views/         Dark dashboard
  store.ts              Atomic JSON persistence
data/                   candidates.json, trades.json, scans.json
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

Conflicts (an exact BUY/SELL tie) are never tracked: with no agreed direction
there is nothing to follow.
