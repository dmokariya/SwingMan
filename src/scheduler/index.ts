/**
 * Periodic scan scheduler.
 *
 * Scans are scheduled away from the opening auction so the first bars of the
 * session never seed a signal, and they reuse the same runner as a manual scan
 * so both persist candidates and update the tracker identically.
 */
function positiveEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Overridable so a paper variant can stagger its scans instead of firing at
// the same moment as the main service.
const SCAN_INTERVAL_MS = positiveEnv("SWINGMAN_SCAN_INTERVAL_MS", 4 * 60 * 60 * 1000);
const FIRST_SCAN_DELAY_MS = positiveEnv("SWINGMAN_FIRST_SCAN_DELAY_MS", 30 * 1000);
/** One transient failure should not wait four hours for the next attempt. */
const RETRY_DELAY_MS = 5 * 60 * 1000;
const MAX_RETRIES = 2;

interface ScanResult {
  status?: string;
  message?: string;
}

type ScanRunner = (trigger: string) => Promise<ScanResult>;

let runner: ScanRunner | null = null;
let intervalId: ReturnType<typeof setInterval> | null = null;
let bootId: ReturnType<typeof setTimeout> | null = null;
let retryId: ReturnType<typeof setTimeout> | null = null;
let retries = 0;

export function setScanRunner(fn: ScanRunner): void {
  runner = fn;
}

async function run(trigger: string): Promise<void> {
  if (!runner) return;
  try {
    const result = await runner(trigger);
    if (result?.status === "complete") {
      retries = 0;
      if (retryId) {
        clearTimeout(retryId);
        retryId = null;
      }
      return;
    }
    const transient =
      result?.status === "failed" &&
      !/rate limited|missing apca/i.test(result.message ?? "");
    if (!transient || retries >= MAX_RETRIES) return;
    retries++;
    if (retryId) clearTimeout(retryId);
    console.warn(
      `[scheduler] scan failed; retry ${retries}/${MAX_RETRIES} in ${RETRY_DELAY_MS / 60000}m`
    );
    retryId = setTimeout(() => {
      retryId = null;
      void run(`${trigger}-retry`);
    }, RETRY_DELAY_MS);
  } catch (e) {
    console.error(`[scheduler] scan runner threw: ${(e as Error).message}`);
  }
}

export function startScheduler(): void {
  if (intervalId) return;
  console.log(`[scheduler] starting; first scan in ${FIRST_SCAN_DELAY_MS / 1000}s, then every ${SCAN_INTERVAL_MS / 3600000}h`);

  bootId = setTimeout(() => {
    void run("scheduled-boot");
  }, FIRST_SCAN_DELAY_MS);

  intervalId = setInterval(() => {
    void run("scheduled");
  }, SCAN_INTERVAL_MS);
}

export function stopScheduler(): void {
  if (intervalId) clearInterval(intervalId);
  if (bootId) clearTimeout(bootId);
  if (retryId) clearTimeout(retryId);
  intervalId = null;
  bootId = null;
  retryId = null;
}
