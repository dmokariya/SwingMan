/**
 * HTTP API + static dashboard.
 *
 * All routes are read-only against the scanner state except the two explicit
 * actions (start a scan, refresh prices). No Alpaca credential is ever echoed
 * back to a client.
 */
import express from "express";
import { hasCredentials, loadCredentials } from "../auth/alpaca.js";
import { runScan, dashboardState, refreshPrices, getProgress } from "../scheduler/scan.js";
import { SP500_COUNT, SP500_GENERATED } from "../engine/sp500.js";
import { etDate, etTime } from "../engine/calendar.js";

export const router = express.Router();

router.get("/health", (_req, res) => {
  res.json({ ok: true, at: new Date().toISOString() });
});

router.get("/state", (_req, res) => {
  const state = dashboardState();
  res.json({
    ...state,
    auth: {
      // Presence only. The secret is never returned, logged, or derivable.
      configured: hasCredentials(),
      paper: loadCredentials().paper,
      keyIdSuffix: loadCredentials().keyId
        ? `...${loadCredentials().keyId.slice(-4)}`
        : null,
    },
    universe: { count: SP500_COUNT, generated: SP500_GENERATED },
    clock: { etDate: etDate(), etTime: etTime() },
  });
});

/** Fire-and-forget: returns immediately, the client polls /state. */
router.post("/scan", (_req, res) => {
  const progress = getProgress();
  if (progress.running) {
    res.status(409).json({
      ok: false,
      message: "A scan is already running.",
      elapsedMs: progress.elapsedMs,
    });
    return;
  }
  void runScan("manual").catch((e) => console.error("[api] scan rejected:", e.message));
  res.status(202).json({ ok: true, message: "Scan started in the background." });
});

router.post("/refresh", async (_req, res) => {
  try {
    const result = await refreshPrices();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(502).json({ ok: false, message: (e as Error).message });
  }
});
