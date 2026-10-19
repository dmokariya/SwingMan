/**
 * HTTP API + static dashboard.
 *
 * All routes are read-only against the scanner state except the two explicit
 * actions (start a scan, refresh prices). No secret is ever echoed to a client;
 * the auth block exposes only presence, paper/live, and the key ID's last four
 * characters.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { hasCredentials, loadCredentials } from "../auth/alpaca.js";
import { runScan, dashboardState, refreshPrices, getProgress } from "../scheduler/scan.js";
import { SP500_COUNT, SP500_GENERATED } from "../engine/sp500.js";
import { etDate, etTime } from "../engine/calendar.js";
import { isAllowedMutation, isLoopbackHost } from "./security.js";

export const router = express.Router();

const ALLOW_REMOTE = (process.env.SWINGMAN_ALLOW_REMOTE || "false").toLowerCase() === "true";

/**
 * Reject a non-loopback Host when remote access was not opted into. This also
 * closes the DNS-rebinding path to the read-only state endpoint.
 */
function hostGuard(req: Request, res: Response, next: NextFunction): void {
  if (!ALLOW_REMOTE && !isLoopbackHost(req.get("host") ?? "")) {
    res.status(403).json({ ok: false, message: "Forbidden: unexpected Host header." });
    return;
  }
  next();
}

/**
 * Reject cross-site and non-loopback mutations. The API has no authentication,
 * so a page the user visits must not be able to trigger scans or price
 * refreshes through their browser.
 */
function mutatingGuard(req: Request, res: Response, next: NextFunction): void {
  if (!isAllowedMutation(req.get("host"), req.get("origin"), ALLOW_REMOTE)) {
    res.status(403).json({
      ok: false,
      message: "Forbidden: mutating requests must be same-origin on the local host.",
    });
    return;
  }
  next();
}

router.use(hostGuard);

router.get("/health", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true, at: new Date().toISOString() });
});

router.get("/state", (_req, res) => {
  const state = dashboardState();
  const credentials = loadCredentials();
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ...state,
    auth: {
      // Presence only. The secret is never returned, logged, or derivable.
      configured: hasCredentials(credentials),
      paper: credentials.paper,
      keyIdSuffix: credentials.keyId ? `...${credentials.keyId.slice(-4)}` : null,
    },
    universe: { count: SP500_COUNT, generated: SP500_GENERATED },
    clock: { etDate: etDate(), etTime: etTime() },
  });
});

/** Fire-and-forget: returns immediately, the client polls /state. */
router.post("/scan", mutatingGuard, (_req, res) => {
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

router.post("/refresh", mutatingGuard, async (_req, res) => {
  try {
    const result = await refreshPrices();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(502).json({ ok: false, message: (e as Error).message });
  }
});
