/** Baby monitor readiness: how often the owner approved what the bucket proposed, so they can judge when to go Automatic. */
import type { Proposal } from "../auto-api";
import type { Item } from "../types";

export const READY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const READY_MIN_DECISIONS = 10;
export const READY_MIN_RATE = 0.9;

export interface Readiness {
  decided: number;
  approved: number;
  rejected: number;
  /** 0..1, undefined with no decisions. */
  rate?: number;
  /** 0..1 mean of the matching items' confidence, undefined when none has one. */
  avgConfidence?: number;
  ready: boolean;
  /** "You approved 18 of 20 (90%) · average confidence 88%", or the nudge when nothing is decided. */
  text: string;
}

const APPROVED = new Set(["executed", "undone", "approved", "executing"]);
const REJECTED = new Set(["rejected", "ignored"]);
const toMs = (t: number): number => (t < 1e12 ? t * 1000 : t);

/** The owner's decision on a proposal: "approved", "rejected", or undefined when it is undecided (pending, stale, held, or run without the owner (automatic, manual)). */
export function decisionOf(p: Pick<Proposal, "state" | "decided_by" | "manual">): "approved" | "rejected" | undefined {
  const state = String(p.state);
  if (REJECTED.has(state)) return "rejected";
  if (p.manual) return undefined;
  if ((APPROVED.has(state) || state === "failed") && p.decided_by) return "approved";
  return undefined;
}

export function bucketReadiness(proposals: Proposal[], items: Pick<Item, "id" | "confidence">[], now: number): Readiness {
  const byId = new Map(items.map(i => [i.id, i]));
  let approved = 0, rejected = 0, confSum = 0, confN = 0;
  for (const p of proposals) {
    const d = decisionOf(p);
    if (!d) continue;
    const at = toMs(p.decided_at ?? p.created_at);
    if (now - at > READY_WINDOW_MS) continue;
    if (d === "approved") approved += 1; else rejected += 1;
    const c = byId.get(p.item_id)?.confidence;
    if (typeof c === "number") { confSum += c; confN += 1; }
  }
  const decided = approved + rejected;
  const rate = decided ? approved / decided : undefined;
  const avgConfidence = confN ? confSum / confN : undefined;
  const ready = decided >= READY_MIN_DECISIONS && (rate ?? 0) >= READY_MIN_RATE;
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const text = decided === 0
    ? `Approve at least ${READY_MIN_DECISIONS} to see if it's ready`
    : `You approved ${approved} of ${decided} (${pct(rate!)})${avgConfidence !== undefined ? ` · average confidence ${pct(avgConfidence)}` : ""}`;
  return { decided, approved, rejected, rate, avgConfidence, ready, text };
}
