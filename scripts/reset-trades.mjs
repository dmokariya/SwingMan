/**
 * Archive the current live ledger and start a clean cohort.
 *
 *   npm run reset-trades -- --yes
 *
 * Nothing is deleted: trades, scans, candidates and the trade archive move to
 * data/archive/<timestamp>/. Restart the service afterwards so the in-memory
 * ledger is cleared too.
 */
import { existsSync, mkdirSync, renameSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.SWINGMAN_DATA_DIR || join(root, "data");

if (!process.argv.includes("--yes")) {
  console.error("Refusing to reset without confirmation.");
  console.error("Run: npm run reset-trades -- --yes");
  process.exit(1);
}

const stamp = new Date()
  .toISOString()
  .replace(/[:.]/g, "-")
  .replace("T", "_")
  .slice(0, 19);
const archive = join(dataDir, "archive", stamp);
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
