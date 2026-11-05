/**
 * Restore a SwingMan backup snapshot.
 *
 *   npm run restore -- --snapshot swingman-backup-YYYY-MM-DD-HHMMSS --force
 *   npm run restore -- --force            # newest snapshot
 *
 * The live data directory is preserved as data.pre-restore-<timestamp>, then
 * replaced with the snapshot. Stop the service first.
 */
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import {
  copyTree,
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

const backupRoot = resolve(expandHome(option("--out", defaultBackupDir())));
const dataDir = resolve(expandHome(option("--data", defaultDataDir(root))));

if (!process.argv.includes("--force")) {
  console.error("Refusing to restore without confirmation.");
  console.error("Run: npm run restore -- --snapshot <name> --force");
  process.exit(1);
}

function snapshots() {
  if (!existsSync(backupRoot)) return [];
  return readdirSync(backupRoot)
    .filter((entry) => /^swingman-backup-.*\.zip$/.test(entry))
    .sort();
}

function resolveArchive(value) {
  if (!value || value === "latest") {
    const all = snapshots();
    if (!all.length) throw new Error(`no snapshots found in ${backupRoot}`);
    return join(backupRoot, all[all.length - 1]);
  }

  const expanded = expandHome(value);
  const candidates = [
    resolve(expanded),
    resolve(expanded.endsWith(".zip") ? expanded : `${expanded}.zip`),
    join(backupRoot, expanded),
    join(backupRoot, expanded.endsWith(".zip") ? expanded : `${expanded}.zip`),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`snapshot not found: ${value}`);
  return found;
}

const tmp = mkdtempSync(join(tmpdir(), "swingman-restore-"));
try {
  const archive = resolveArchive(option("--snapshot"));
  execFileSync("unzip", ["-t", "-q", archive], { stdio: "ignore" });
  execFileSync("unzip", ["-q", archive, "-d", tmp]);

  const source = join(tmp, "data");
  if (!existsSync(source)) throw new Error(`snapshot ${archive} does not contain data/`);

  const manifestPath = join(tmp, "manifest.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
    if (manifest.format !== "swingman-backup") {
      throw new Error(`snapshot ${archive} has an unknown manifest format`);
    }
    for (const file of manifest.files ?? []) {
      const filePath = join(source, file.path);
      if (!existsSync(filePath)) {
        throw new Error(`snapshot is incomplete: missing ${file.path}`);
      }
      if (file.sha256) {
        const actual = createHash("sha256").update(readFileSync(filePath)).digest("hex");
        if (actual !== file.sha256) {
          throw new Error(`checksum mismatch for ${file.path}`);
        }
      }
    }
    console.log(`Verified ${manifest.files?.length ?? 0} file(s) from snapshot`);
  }

  let preserved = null;
  if (existsSync(dataDir)) {
    preserved = `${dataDir}.pre-restore-${timestamp()}`;
    renameSync(dataDir, preserved);
  }
  mkdirSync(dataDir, { recursive: true });
  copyTree(source, dataDir);

  console.log(`Restored: ${archive}`);
  console.log(`files=${walkFiles(dataDir).length} target=${dataDir}`);
  if (preserved) console.log(`Previous data preserved at: ${preserved}`);
  console.log("Restart the service to load the restored ledger.");
} catch (error) {
  console.error(`Restore failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
