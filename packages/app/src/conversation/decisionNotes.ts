import type { DecisionNote } from "./decisions";
import { formatProposalResult } from "./proposalResult";
import type { Proposal } from "../desktop/commander/api";

/** Answered proposals made from `threadId`, as conversation notes. Later entries win per id (a just-answered proposal overrides a stale poll). Undated or foreign ones are left out. */
export function decisionNotesOf(answered: readonly Proposal[], threadId: string | null): DecisionNote[] {
  const byId = new Map<string, Proposal>();
  for (const p of answered) if (p.status !== "pending") byId.set(p.id, p);
  const notes: DecisionNote[] = [];
  for (const p of byId.values()) {
    const at = p.decided_at ? Date.parse(p.decided_at) : NaN;
    if (!threadId || p.caller_thread !== threadId || Number.isNaN(at)) continue;
    // Replaced by a newer version of the same question: the newer one tells the story.
    if (p.status === "superseded") continue;
    const status = p.status === "approved" ? "approved" : p.status === "failed" ? "failed" : p.status === "expired" ? "expired" : "declined";
    const result = status === "approved" ? formatProposalResult(p.result) : undefined;
    notes.push({ id: `decision:${p.id}`, at, status, summary: p.summary, error: p.error, ...(result && result !== "Approved." ? { result } : {}) });
  }
  return notes;
}
