/**
 * Periodic scan scheduler.
 *
 * Scans are scheduled away from the opening auction so the first bars of the
 * session never seed a signal, and they reuse the same runner as a manual scan
 * so both persist candidates and update the tracker identically.
 */
const SCAN_INTERVAL_MS = 4 * 60 * 60 * 1000; // every 4 hours
const FIRST_SCAN_DELAY_MS = 30 * 1000;

type ScanRunner = (trigger: string) => Promise<unknown>;

let runner: ScanRunner | null = null;
let intervalId: ReturnType<typeof setInterval> | null = null;
let bootId: ReturnType<typeof setTimeout> | null = null;

export function setScanRunner(fn: ScanRunner): void {
  runner = fn;
}

export function startScheduler(): void {
  if (intervalId) return;
  console.log(`[scheduler] starting; first scan in ${FIRST_SCAN_DELAY_MS / 1000}s, then every ${SCAN_INTERVAL_MS / 3600000}h`);

  bootId = setTimeout(() => {
    void runner?.("scheduled-boot");
  }, FIRST_SCAN_DELAY_MS);

  intervalId = setInterval(() => {
    void runner?.("scheduled");
  }, SCAN_INTERVAL_MS);
}

export function stopScheduler(): void {
  if (intervalId) clearInterval(intervalId);
  if (bootId) clearTimeout(bootId);
  intervalId = null;
  bootId = null;
}
