/**
 * Disk persistence.
 *
 * Every write is atomic (temp file + rename) so a crash mid-write cannot leave
 * a truncated JSON file that silently loses the tracked-trade ledger. State
 * lives under the repo's data/ directory and survives restarts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/store.ts -> src/ -> <project root>/data
export const DATA_DIR = process.env.SWINGMAN_DATA_DIR || join(__dirname, "..", "data");

export function ensureDataDir(): string {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  return DATA_DIR;
}

export function readJson<T>(name: string, fallback: T): T {
  const file = join(ensureDataDir(), name);
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as T;
  } catch (e) {
    // A corrupt file must not take the whole service down, but it also must
    // not be silently overwritten and lost.
    const quarantine = `${file}.corrupt-${Date.now()}`;
    try {
      renameSync(file, quarantine);
      console.error(`[store] ${name} was unreadable; moved to ${quarantine}`);
    } catch {
      console.error(`[store] ${name} was unreadable and could not be quarantined`);
    }
    return fallback;
  }
}

export function writeJson(name: string, value: unknown): void {
  const file = join(ensureDataDir(), name);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), "utf-8");
  renameSync(tmp, file);
}
