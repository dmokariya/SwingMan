/**
 * Archive the current live ledger and start a clean cohort.
 *
 *   npm run reset-trades -- --yes
 *
 * Nothing is deleted: trades, scans, candidates and the trade archive move to
 * ~/Documents/TradingBackups/SwingMan/resets/<timestamp>/ (override with
 * SWINGMAN_BACKUP_DIR). Restart the service afterwards so the in-memory ledger
 * is cleared too.
 */
import { existsSync, mkdirSync, renameSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { defaultBackupDir, defaultDataDir, timestamp } from "./backup-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = defaultDataDir(root);

if (!process.argv.includes("--yes")) {
  console.error("Refusing to reset without confirmation.");
  console.error("Run: npm run reset-trades -- --yes");
  process.exit(1);
}

const archive = resolve(join(defaultBackupDir(), "resets", timestamp()));
mkdirSync(archive, { recursive: true });

const files = ["trades.json", "trades-archive.json", "scans.json", "candidates.json"];
let moved = 0;
for (const name of files) {
  const src = join(dataDir, name);
  if (!existsSync(src)) continue;
  renameSync(src, join(archive, name));
  moved++;
}

console.log(`Archived ${moved} file(s) to ${archive}`);
console.log("Restart the service to clear the in-memory ledger.");
