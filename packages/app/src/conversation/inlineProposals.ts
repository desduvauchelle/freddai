import type { Proposal } from "../desktop/commander/api";

/** A held action is asked once, in the conversation it came from, and lapses after a day. The host applies the same limit when it expires proposals. */
export const PROPOSAL_QUESTION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The pending proposals to ask about inline in one chief conversation, oldest first so they read in the order they were asked.
 * A proposal belongs to the conversation that made it (`caller_thread`). One without an originating conversation (an email follow-up)
 * is asked in the chief's main conversation, so it is never stranded. There is no queue: anything else is not shown anywhere.
 */
export function inlineProposalsFor(proposals: readonly Proposal[], thread: string | null | undefined, isChiefMain: boolean, now: number = Date.now()): Proposal[] {
  if (!thread) return [];
  return proposals
    .filter((p) => p.status === "pending")
    .filter((p) => { const at = Date.parse(p.created_at); return Number.isFinite(at) && now - at <= PROPOSAL_QUESTION_TTL_MS; })
    .filter((p) => (p.caller_thread ? p.caller_thread === thread : isChiefMain))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
}
