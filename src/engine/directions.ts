/**
 * Direction allow-list for paper variants.
 *
 * The main service scans both sides. A long-only variant runs the same code
 * with SWINGMAN_DIRECTIONS=BUY in its own data directory, so its ledger never
 * touches the main cohort. CONFLICT rows are kept because they have no
 * direction and are never tracked.
 */
import type { Candidate } from "./signals.js";

export type AllowedDirection = "BUY" | "SELL";

export function parseDirections(raw: string | undefined): Set<AllowedDirection> {
  const parsed = (raw ?? "BUY,SELL")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is AllowedDirection => s === "BUY" || s === "SELL");
  return new Set<AllowedDirection>(parsed.length ? parsed : ["BUY", "SELL"]);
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
