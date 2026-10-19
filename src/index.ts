import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { router } from "./server/app.js";
import { runScan } from "./scheduler/scan.js";
import { startScheduler, setScanRunner } from "./scheduler/index.js";
import { hasCredentials, loadCredentials } from "./auth/alpaca.js";
import { SP500_COUNT, SP500_GENERATED } from "./engine/sp500.js";
import { isLoopbackHost } from "./server/security.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const requestedPort = Number(process.env.PORT || 8080);
const PORT =
  Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
    ? requestedPort
    : 8080;
const HOST = process.env.HOST || "127.0.0.1";
const ALLOW_REMOTE = (process.env.SWINGMAN_ALLOW_REMOTE || "false").toLowerCase() === "true";

// The API is unauthenticated. Binding it to a non-loopback interface is an
// explicit, opt-in decision; a typo in HOST must not silently expose the
// tracker and scan trigger to the LAN.
if (!isLoopbackHost(HOST) && !ALLOW_REMOTE) {
  console.error(
    `Refusing to bind to ${HOST}: the API is unauthenticated. ` +
      "Set SWINGMAN_ALLOW_REMOTE=true to override (and put auth in front of it)."
  );
  process.exit(1);
}

const app = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});
app.use(express.json());
app.use("/api", router);
app.use(express.static(join(__dirname, "server", "views")));

app.get("/", (_req, res) => {
  res.sendFile(join(__dirname, "server", "views", "index.html"));
});

if (ALLOW_REMOTE) {
  console.warn(`[server] remote access enabled on ${HOST}:${PORT}; the API is still unauthenticated`);
}

const server = app.listen(PORT, HOST, () => {
  const creds = loadCredentials();
  console.log(`SwingMan running at http://${HOST}:${PORT}`);
  console.log(`Universe: ${SP500_COUNT} S&P 500 symbols (generated ${SP500_GENERATED})`);
  console.log(
    `Alpaca: ${creds.paper ? "PAPER" : "LIVE"} | data=${creds.dataBaseUrl} | api=${creds.apiBaseUrl}`
  );
  console.log(
    hasCredentials(creds)
      ? `Credentials loaded (key ...${creds.keyId.slice(-4)})`
      : "WARNING: no credentials found in .env - add APCA_API_KEY_ID and APCA_API_SECRET_KEY"
  );

  // Scheduled scans go through the same runner as manual ones so both persist
  // candidates, open trades and re-price the tracker.
  setScanRunner((trigger) => runScan(trigger));
  startScheduler();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[server] ${signal} received, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
