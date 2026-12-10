/** Proposal helpers shared by the per-bucket RunLog (rules/RunLog.tsx) and the all-buckets activity model (activity/activity-model.ts). */
import type { NotePass, Proposal, StepResult } from "../auto-api";

/** Shown instead of the running label while a skill step waits for an approval inside its thread. */
export const SKILL_AWAITING = "Waiting for your OK in the skill thread";

/** Proposal states that still wait for the owner or the host. */
export const WAITING = new Set(["pending", "approved", "executing"]);

/** One line of the evidence text, e.g. `From: Ana` for label "From". */
export const evid = (p: Proposal, label: string): string | undefined =>
  p.evidence.map(e => e.text.split("\n").find(l => l.startsWith(`${label}:`))).find(Boolean)?.slice(label.length + 1).trim();

/** The kind of a step: from the proposal's action preview, else the step id. */
export const stepKindOf = (p: Proposal, stepId: string): string => p.actions.find(a => a.step_id === stepId)?.kind ?? stepId;

/** How a finished proposal came about. Waiting proposals are described by the caller ("Waiting for your OK"). */
export function howRan(p: Proposal): string {
  if (p.manual) return "Manual run";
  if (p.decided_by) return "Baby monitor · approved by you";
  return "Automatic";
}

export type ResultState = "done" | "undone" | "running" | "failed" | "skipped";
/** What one step result means. `note`: an unsubscribe that was not possible (not an error). `error`: what failed, in the host's words, without the step label. */
export interface ResultOutcome { state: ResultState; note?: string; error?: string; unsupported?: boolean }

export function resultOutcome(r: StepResult, kind: string, undoneAt: number | null | undefined): ResultOutcome {
  if (r.state === "executed") return { state: undoneAt ? "undone" : "done" };
  if (r.state === "undone") return { state: "undone" };
  if (r.state === "running") return r.awaiting_approval ? { state: "running", note: SKILL_AWAITING } : { state: "running" };
  if (r.state === "failed" && kind === "unsubscribe") return { state: "skipped", note: `unsubscribe not possible${r.error ? ` (${r.error})` : ""}` };
  if (r.state === "failed") return { state: "failed", error: r.error ?? "failed" };
  if (r.state === "unsupported") return { state: "failed", error: "not supported for this mailbox", unsupported: true };
  return { state: "skipped" };
}

/** What became of one logged note pass. `waiting`: Baby monitor, the proposed update still waits for the owner (never "unchanged"). */
export type NotePassState = "updated" | "unchanged" | "waiting" | "approved" | "rejected" | "ended";
export interface NotePassView { state: NotePassState; /** One line for the log, e.g. `Note "X": update proposed, waiting for your approval`. */ text: string }

/**
 * `proposals`: the bucket's proposals when known. A pass with `awaiting_approval` is looked up by its `proposal_id`: pending (or unknown) = waiting for approval,
 * executed = approved and written, rejected = rejected (the note stayed as it was), anything else = the proposal ended without writing.
 */
export function notePassView(n: NotePass, proposals?: readonly Pick<Proposal, "id" | "state">[]): NotePassView {
  const sum = n.summary ? `: ${n.summary}` : "";
  if (!n.awaiting_approval) return n.changed ? { state: "updated", text: `Note "${n.title}" updated${sum}` } : { state: "unchanged", text: `Note "${n.title}" unchanged${sum}` };
  const st = proposals?.find(p => p.id === n.proposal_id)?.state;
  if (!st || st === "pending") return { state: "waiting", text: `Note "${n.title}": update proposed, waiting for your approval${sum}` };
  if (st === "executed" || st === "partial" || st === "approved" || st === "executing") return { state: "approved", text: `Note "${n.title}": proposed update approved${sum}` };
  if (st === "rejected") return { state: "rejected", text: `Note "${n.title}": proposed update rejected, the note was not changed${sum}` };
  return { state: "ended", text: `Note "${n.title}": proposed update ended without changing the note (${st})${sum}` };
}
