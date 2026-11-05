/**
 * Direction allow-list for paper variants.
 *
 * The short side is disabled by default: a process tracks BUY signals unless
 * SWINGMAN_DIRECTIONS explicitly includes SELL. A variant still runs the same
 * code with its own SWINGMAN_DATA_DIR, so its ledger never touches the main
 * cohort. CONFLICT rows are kept because they have no direction and are never
 * tracked.
 */
import type { Candidate } from "./signals.js";

export type AllowedDirection = "BUY" | "SELL";

export function parseDirections(raw: string | undefined): Set<AllowedDirection> {
  const parsed = (raw ?? "BUY")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is AllowedDirection => s === "BUY" || s === "SELL");
  return new Set<AllowedDirection>(parsed.length ? parsed : ["BUY"]);
}

export function keepsCandidate(candidate: Candidate, allowed: Set<AllowedDirection>): boolean {
  if (allowed.size >= 2) return true;
  if (candidate.finalSignal === "CONFLICT") return true;
  return allowed.has(candidate.finalSignal);
}

export function filterCandidates(
  candidates: Candidate[],
  allowed: Set<AllowedDirection>
): Candidate[] {
  if (allowed.size >= 2) return candidates;
  return candidates.filter((c) => keepsCandidate(c, allowed));
}
