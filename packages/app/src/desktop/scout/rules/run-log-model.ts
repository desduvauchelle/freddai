/** Proposal helpers shared by the per-bucket RunLog (rules/RunLog.tsx) and the all-buckets activity model (activity/activity-model.ts). */
import type { NotePass, Proposal, StepResult, UnsubscribeEvidence } from "../auto-api";

/** Shown instead of the running label while a skill step waits for an approval inside its thread. */
export const SKILL_AWAITING = "Waiting for your OK in the skill thread";

/** Proposal states that still wait for the owner or the host. A parked "only after read" run is `executing` too: check `waitingForRead` first. */
export const WAITING = new Set(["pending", "approved", "executing"]);

/** A bucket with "Only after marked as read" parks its archive/delete/label/unsubscribe/feed steps: the proposal stays `executing`, each parked step result is `running` with `evidence.waiting_for === "read"`. Nothing here needs the owner. */
export const WAITING_READ = "Waiting until read";
export const STEP_WAITS_READ = "Waits until read";
export const isWaitingForReadResult = (r: Pick<StepResult, "state" | "evidence">): boolean => r.state === "running" && r.evidence?.waiting_for === "read";
export const waitingForOwner = (p: Pick<Proposal, "state" | "results">): boolean => p.state === "executing" && p.results.some(isWaitingForOwnerResult);
export const waitingForRead = (p: Pick<Proposal, "state" | "results">): boolean => p.state === "executing" && p.results.some(isWaitingForReadResult);
/** A step whose agent thread was interrupted (app restart) and now waits for the owner: still `running`, `evidence.waiting_for === "owner"`, the proposal stays `executing`. Not a failure. */
export const WAITING_OWNER = "Waiting for you in the thread";
export const isWaitingForOwnerResult = (r: Pick<StepResult, "state" | "evidence">): boolean => r.state === "running" && r.evidence?.waiting_for === "owner";
/** The thread id behind a step result (`evidence.thread`), when it has one. */
export const threadOfResult = (r: Pick<StepResult, "evidence"> | undefined): string | undefined => { const t = r?.evidence?.thread; return typeof t === "string" && t ? t : undefined; };

const relIn = (ms: number): string => {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} h` : `${Math.round(h / 24)} d`;
};
/**
 * The calm, non-failure note of a skipped unsubscribe step with a soft outcome (the email was archived, the unsubscribe just did not work); undefined for every other result.
 * `reason` is the raw engine error, for a tooltip only. `now` (ms) adds "in 2 h" to a scheduled retry.
 */
export function unsubscribeNote(r: Pick<StepResult, "state" | "evidence"> | undefined, now?: number): { text: string; reason?: string } | undefined {
  if (!r || r.state !== "skipped") return undefined;
  const raw = r.evidence?.unsubscribe;
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as UnsubscribeEvidence;
  const reason = typeof u.reason === "string" && u.reason.trim() ? u.reason.trim() : undefined;
  if (u.outcome === "unavailable") return { text: `Unsubscribe not available${u.muted ? " \u00b7 future mail from this sender is archived automatically" : ""}`, ...(reason ? { reason } : {}) };
  if (u.outcome === "retry_scheduled") {
    const at = typeof u.next_retry_at === "number" && Number.isFinite(u.next_retry_at) ? u.next_retry_at : undefined;
    return { text: `Unsubscribe will be retried automatically${now !== undefined && at !== undefined && at > now ? ` in ${relIn(at - now)}` : ""}`, ...(reason ? { reason } : {}) };
  }
  return undefined;
}
/** Plain-language reason a sender could not be unsubscribed, from the host's failure `kind`. */
export function unsubscribeKindText(kind: string | undefined): string {
  const k = (kind ?? "").toLowerCase();
  if (/^http_4/.test(k)) return "the unsubscribe page rejected the request";
  if (/^http_5/.test(k) || k === "network") return "the unsubscribe page kept failing";
  if (k === "no_form" || k === "javascript_page" || k === "ambiguous_choices") return "the unsubscribe page needs a manual step";
  if (k === "provider_hid_url") return "the mail provider hid the unsubscribe link";
  return "no working unsubscribe route";
}

/**
 * A deferral that ended without running ("Only after marked as read": bucket deleted/disabled/changed, or the email no longer exists): the host sets the proposal
 * `stale`, its waiting steps `skipped` with error "Not run: <why>", and `held_reason` to <why>. That is not the "stale" of an unrun proposal that needs the owner's
 * re-approval after a bucket edit: nothing is waiting for the owner. Recognised by the skipped "Not run" results (or a held reason that says so).
 */
const NOT_RUN_RE = /^Not run\b/i;
export const endedWithoutRunning = (p: Pick<Proposal, "state" | "results" | "held_reason">): boolean =>
  p.state === "stale" && (NOT_RUN_RE.test(p.held_reason?.trim() ?? "") || p.results.some(r => r.state === "skipped" && NOT_RUN_RE.test(r.error?.trim() ?? "")));
/** The sentence to show for an ended deferral, always starting "Not run"; undefined for any other proposal. */
export function notRunReason(p: Pick<Proposal, "state" | "results" | "held_reason">): string | undefined {
  if (!endedWithoutRunning(p)) return undefined;
  const raw = p.held_reason?.trim() || p.results.find(r => r.state === "skipped" && r.error?.trim())?.error?.trim() || "";
  return !raw ? "Not run" : NOT_RUN_RE.test(raw) ? raw : `Not run: ${raw}`;
}
/** The host's read-state lookup errors on the parked steps ("Could not check whether this was read: ..."), de-duplicated. Empty when the check works. */
export const readCheckErrors = (p: Pick<Proposal, "state" | "results">): string[] =>
  waitingForRead(p) ? [...new Set(p.results.filter(r => isWaitingForReadResult(r) && r.error?.trim()).map(r => r.error!.trim()))] : [];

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

export type ResultState = "done" | "undone" | "running" | "waiting_read" | "failed" | "skipped";
/** What one step result means. `note`: an unsubscribe that was not possible (not an error). `error`: what failed, in the host's words, without the step label (on `waiting_read`: the read-check error, the step is still waiting and will be retried). */
export interface ResultOutcome { state: ResultState; note?: string; /** `note` is a calm remark, not a warning (soft unsubscribe outcome). */ soft?: boolean; /** The raw technical reason behind `note`, for a tooltip. */ reason?: string; error?: string; unsupported?: boolean; /** A skipped step the host ended without running ("Not run: <why>"). */ notRun?: string }

export function resultOutcome(r: StepResult, kind: string, undoneAt: number | null | undefined): ResultOutcome {
  if (r.state === "executed") return { state: undoneAt ? "undone" : "done" };
  if (r.state === "undone") return { state: "undone" };
  if (isWaitingForOwnerResult(r)) return { state: "running", note: WAITING_OWNER, soft: true };
  if (isWaitingForReadResult(r)) return { state: "waiting_read", ...(r.error?.trim() ? { error: r.error.trim() } : {}) };
  if (r.state === "running") return r.awaiting_approval ? { state: "running", note: SKILL_AWAITING } : { state: "running" };
  if (r.state === "failed" && kind === "unsubscribe") return { state: "skipped", note: `unsubscribe not possible${r.error ? ` (${r.error})` : ""}` };
  if (r.state === "failed") return { state: "failed", error: r.error ?? "failed" };
  if (r.state === "unsupported") return { state: "failed", error: "not supported for this mailbox", unsupported: true };
  const soft = unsubscribeNote(r);
  if (soft) return { state: "skipped", note: soft.text, soft: true, ...(soft.reason ? { reason: soft.reason } : {}) };
  if (r.state === "skipped" && NOT_RUN_RE.test(r.error?.trim() ?? "")) return { state: "skipped", notRun: r.error!.trim() };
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
