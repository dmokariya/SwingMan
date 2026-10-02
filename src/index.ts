import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { router } from "./server/app.js";
import { runScan } from "./scheduler/scan.js";
import { startScheduler, setScanRunner } from "./scheduler/index.js";
import { hasCredentials, loadCredentials } from "./auth/alpaca.js";
import { SP500_COUNT, SP500_GENERATED } from "./engine/sp500.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = 8080;

const app = express();
app.use(express.json());
app.use("/api", router);
app.use(express.static(join(__dirname, "server", "views")));

app.get("/", (_req, res) => {
  res.sendFile(join(__dirname, "server", "views", "index.html"));
});

// Loopback by default: the API is unauthenticated, so exposing it on the LAN
// would let anyone trigger scans and read the tracker.
const HOST = process.env.HOST || "127.0.0.1";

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
