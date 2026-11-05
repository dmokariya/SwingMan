/**
 * Snapshot SwingMan's durable state.
 *
 *   npm run backup
 *   npm run backup -- --out ~/Documents/TradingBackups/SwingMan --keep 30
 *
 * A snapshot is a timestamped zip under ~/Documents/TradingBackups/SwingMan/
 * by default, containing the live data directory plus a manifest with a
 * SHA-256 per file. .env, logs and build output are never included.
 */
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import {
  backupReadme,
  defaultBackupDir,
  defaultDataDir,
  expandHome,
  timestamp,
  walkFiles,
} from "./backup-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function option(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const dataDir = resolve(expandHome(option("--data", defaultDataDir(root))));
const backupRoot = resolve(expandHome(option("--out", defaultBackupDir())));
const keep = Math.max(1, Number(option("--keep", process.env.SWINGMAN_BACKUP_KEEP || 30)) || 30);

if (!existsSync(dataDir) || !statSync(dataDir).isDirectory()) {
  console.error(`Backup failed: data directory not found: ${dataDir}`);
  process.exit(1);
}

mkdirSync(backupRoot, { recursive: true });

const ts = timestamp();
let name = `swingman-backup-${ts}`;
for (let n = 2; existsSync(join(backupRoot, `${name}.zip`)); n++) {
  name = `swingman-backup-${ts}-${n}`;
}
const archive = join(backupRoot, `${name}.zip`);
const staging = join(backupRoot, `.${name}.staging`);
const stagingData = join(staging, "data");

function gitSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

try {
  mkdirSync(stagingData, { recursive: true });

  // Copy every durable data file into the staging directory. walkFiles skips
  // transient side files and the old in-repo archive folder.
  const files = [];
  for (const entry of walkFiles(dataDir)) {
    const to = join(stagingData, entry.rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(entry.path, to);
    files.push({ path: entry.rel, size: entry.size, sha256: sha256(entry.path) });
  }
  const sourceBytes = files.reduce((sum, file) => sum + file.size, 0);

  const manifest = {
    format: "swingman-backup",
    version: 1,
    createdAt: new Date().toISOString(),
    name,
    dataDir,
    git: gitSha(),
    files,
  };
  writeFileSync(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");

  const zipBin = existsSync("/usr/bin/zip") ? "/usr/bin/zip" : "zip";
  execFileSync(zipBin, ["-r", "-q", archive, "data", "manifest.json"], { cwd: staging });
  rmSync(staging, { recursive: true, force: true });
  writeFileSync(join(backupRoot, "README-BACKUP-RESTORE.txt"), backupReadme(backupRoot), "utf-8");

  // Retention: keep the newest N snapshots, delete older ones.
  const snapshots = readdirSync(backupRoot)
    .filter((entry) => /^swingman-backup-.*\.zip$/.test(entry))
    .sort();
  for (const old of snapshots.slice(0, Math.max(0, snapshots.length - keep))) {
    unlinkSync(join(backupRoot, old));
  }

  console.log(`Backup written: ${archive}`);
  console.log(`files=${files.length} source_bytes=${sourceBytes} kept=${Math.min(snapshots.length, keep)}`);
} catch (error) {
  rmSync(staging, { recursive: true, force: true });
  if (existsSync(archive)) unlinkSync(archive);
  console.error(`Backup failed: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
