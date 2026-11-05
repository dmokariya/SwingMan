/**
 * Shared paths and helpers for SwingMan's local backups.
 *
 * Backups always live under the user's Documents/TradingBackups folder so they
 * sit alongside the other trading apps' disaster-recovery data:
 *
 *   ~/Documents/TradingBackups/SwingMan/
 *
 * SWINGMAN_BACKUP_DIR is the only override; it is useful for tests and for a
 * second drive. Nothing here ever reads or writes secrets.
 */
import dotenv from "dotenv";
import { copyFileSync, mkdirSync, readdirSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, join, relative, sep } from "path";
import { fileURLToPath } from "url";

const PROJECT = "SwingMan";

// Standalone npm scripts do not import src/index.ts, so load the repo .env here
// as well. Existing shell variables still win (dotenv never overrides them).
dotenv.config({ path: join(dirname(fileURLToPath(import.meta.url)), "..", ".env") });

export function expandHome(value) {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/** Canonical backup root: <home>/Documents/TradingBackups/SwingMan. */
export function defaultBackupDir() {
  return process.env.SWINGMAN_BACKUP_DIR
    ? expandHome(process.env.SWINGMAN_BACKUP_DIR)
    : join(homedir(), "Documents", "TradingBackups", PROJECT);
}

/** The ledger directory: SWINGMAN_DATA_DIR, or the repo's data/ folder. */
export function defaultDataDir(root) {
  return process.env.SWINGMAN_DATA_DIR
    ? expandHome(process.env.SWINGMAN_DATA_DIR)
    : join(root, "data");
}

/** Sortable UTC timestamp, e.g. 2026-11-05-061953. */
export function timestamp(date = new Date()) {
  return date
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "-")
    .slice(0, 19);
}

// Runtime state, not recovery state. Archives are already backups, and the
// rest are transient side files or OS noise.
const SKIP_DIRS = new Set(["archive", "node_modules", ".git"]);
const SKIP_FILES = new Set([".DS_Store"]);

function isSkippedFile(name) {
  return (
    SKIP_FILES.has(name) ||
    name.endsWith(".tmp") ||
    name.includes(".corrupt-") ||
    name.includes(".shrink-")
  );
}

/** List every durable file under dir, relative to dir. */
export function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(full, base, out);
    } else if (entry.isFile() && !isSkippedFile(entry.name)) {
      out.push({
        path: full,
        rel: relative(base, full).split(sep).join("/"),
        size: statSync(full).size,
      });
    }
  }
  return out;
}

/** Copy the durable files under src to dest, preserving relative paths. */
export function copyTree(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      copyTree(from, to);
    } else if (entry.isFile() && !isSkippedFile(entry.name)) {
      copyFileSync(from, to);
    }
  }
}

export function backupReadme(backupDir) {
  return [
    "SWINGMAN — LOCAL BACKUP & RESTORE",
    "=================================",
    "",
    `This folder is SwingMan's local backup location:`,
    `  ${backupDir}`,
    "",
    "WHAT IS HERE",
    "------------",
    "  swingman-backup-YYYY-MM-DD-HHMMSS.zip  one versioned snapshot per backup",
    "  resets/<timestamp>/                    pre-reset copies from `npm run reset-trades`",
    "  README-BACKUP-RESTORE.txt              this file",
    "",
    "Each snapshot contains:",
    "  data/           the live ledger (trades, scans, candidates, variants)",
    "  manifest.json   timestamp, git commit, file sizes and SHA-256 checksums",
    "",
    "SECRETS ARE NEVER INCLUDED",
    "--------------------------",
    "  .env, logs, node_modules, dist and the already-archived data/archive folder",
    "  are deliberately excluded. Re-create .env after moving to a new machine.",
    "",
    "CREATE A BACKUP NOW",
    "-------------------",
    "  npm run backup",
    "  npm run backup -- --out /path/to/elsewhere --keep 30",
    "",
    "RESTORE A SNAPSHOT",
    "------------------",
    "  1. Stop the SwingMan service (and the long-only variant, if installed).",
    "  2. From the repo:",
    "",
    "       npm run restore -- --snapshot swingman-backup-YYYY-MM-DD-HHMMSS --force",
    "",
    "     Omit --snapshot to restore the newest one.",
    "     The current data/ folder is preserved as data.pre-restore-<timestamp>.",
    "  3. Restart the service.",
    "",
    "OVERRIDE THE LOCATION",
    "---------------------",
    "  SWINGMAN_BACKUP_DIR=/path/to/backups npm run backup",
    "",
  ].join("\n");
}
