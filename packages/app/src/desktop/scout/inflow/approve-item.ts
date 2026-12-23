/**
 * Approve for an Inflow row that has no host proposal. Approving must actually run the bucket's steps
 * (`scout_auto_run_item`) and only then mark the email done; a local-only "approve" would show "Approved"
 * while the email still sits in Gmail. Shared by InflowCheck and InflowInbox.
 */
import type { ActionPreview, Proposal, ScoutAutoApi } from "../auto-api";
import { outcomeSummary, skillOf } from "../proposals/proposals-model";
import type { Bucket, Item } from "../types";
import { waitingForRead } from "../rules/run-log-model";
import { enabledSteps, hostRevision, msg, NO_MAIL_ACTION } from "../rules/run-bucket";

export type ApproveRunApi = Pick<ScoutAutoApi, "state" | "runItem"> & Partial<Pick<ScoutAutoApi, "runStatus">>;
/** A `use_skill` step is still working in its own thread: not done, not failed. */
export interface RunningSkill { skill: string; proposalId: string }
export type ApproveResult = { ok: true; running?: RunningSkill } | { ok: false; error: string };

/** What a proposal's state means for the owner right after an approve. */
export type ProposalOutcome = { kind: "done" } | { kind: "running"; skill: string } | { kind: "waiting_read" } | { kind: "failed"; error: string };

/** The skill name of a still-running `use_skill` step ("a skill" when the host gave no name), or undefined when no skill step is running. */
export function runningSkillOf(p: Pick<Proposal, "results"> & { actions?: Pick<ActionPreview, "step_id" | "kind" | "args">[] }): string | undefined {
  for (const r of p.results ?? []) {
    if (r.state !== "running") continue;
    const a = p.actions?.find(x => x.step_id === r.step_id);
    if (a ? a.kind === "use_skill" : !!r.evidence?.thread) return (a ? skillOf(a) : undefined) ?? "a skill";
  }
  return undefined;
}
/** The text of the first step error, else a generic line for the state. */
export function failureReason(p: Pick<Proposal, "state" | "results" | "stop_reason" | "held_reason"> & { actions?: Pick<ActionPreview, "step_id" | "kind">[] }): string {
  // `executed` (and `undone`) are never failures: do not word them as "did not finish".
  if (p.state === "executed") return "Done: nothing failed.";
  if (p.state === "undone") return "Undone.";
  // A partial run says what did happen and what did not: "Archived · Unsubscribe failed: <exact reason>".
  if (p.state === "partial" && p.actions?.length) { const t = outcomeSummary({ actions: p.actions as ActionPreview[], results: p.results }); if (t) return t; }
  const failed = p.results.find(s => s.state === "failed" && s.error) ?? p.results.find(s => s.error);
  return failed?.error ?? (p.state === "failed" ? p.stop_reason ?? p.held_reason ?? "The bucket's steps failed." : p.state === "partial" ? "Some of the bucket's steps failed." : `The bucket's steps did not finish (state: ${p.state}).`);
}
/** executed = done; executing with steps parked until read = waiting_read; executing with a running skill step = running; everything else (failed, partial, executing with no skill running, ...) = failed. */
export function classifyProposal(p: Pick<Proposal, "state" | "results" | "stop_reason" | "held_reason"> & { actions?: Pick<ActionPreview, "step_id" | "kind" | "args">[] }): ProposalOutcome {
  if (p.state === "executed") return { kind: "done" };
  // Parked until the mail is read ("Only after marked as read"): the other steps ran, the rest waits. Neither a failure nor a running skill.
  if (waitingForRead(p)) return { kind: "waiting_read" };
  if (p.state === "executing") { const skill = runningSkillOf(p); if (skill) return { kind: "running", skill }; }
  return { kind: "failed", error: failureReason(p) };
}

/**
 * True when Retry on this failed/partial proposal must run the bucket's CURRENT steps instead of replaying the old plan: its bucket
 * revision is no longer the host's current one (a step was added or changed since). The host refuses to replay such a proposal
 * ("Bucket changed since this was proposed"), so the UI goes straight to `approveWithoutProposal`, which files a fresh proposal at the
 * current revision and runs it. This works against hosts that predate the refusal text too. A host that cannot answer is logged and the
 * normal retry path (and its stale-error fallback) applies.
 */
export async function retryNeedsCurrentSteps(api: Pick<ScoutAutoApi, "state"> | undefined, bucketId: string | undefined, p: Pick<Proposal, "state" | "bucket_revision"> | undefined): Promise<boolean> {
  if (!api || !bucketId || !p || (p.state !== "failed" && p.state !== "partial")) return false;
  try { return (await hostRevision(api, bucketId)) !== p.bucket_revision; }
  catch (e) { console.error("scout.retry_revision_check_failed", { bucketId, error: msg(e) }); return false; }
}

/** Polls `runStatus` with backoff until the proposal settles; calls `onSettled` once ("timeout" when it is still running after the last poll). Returns a cancel function. */
export function watchRunningProposal(api: Pick<ScoutAutoApi, "runStatus">, proposalId: string, onSettled: (o: ProposalOutcome | { kind: "timeout" }) => void, delays: number[] = [2000, 4000, 8000, 15000, 30000]): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const step = (n: number) => {
    if (n >= delays.length) { onSettled({ kind: "timeout" }); return; }
    timer = setTimeout(async () => {
      if (stopped) return;
      try {
        const { proposal } = await api.runStatus(proposalId);
        if (stopped) return;
        const o = classifyProposal(proposal);
        if (o.kind === "running") step(n + 1); else onSettled(o);
      } catch (e) { if (!stopped) onSettled({ kind: "failed", error: `Could not read the run status: ${msg(e)}` }); }
    }, delays[n]);
  };
  step(0);
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

/** Stable per bucket + email: the host answers a repeated request id with the first result, so a double click runs once. */
export const approveRequestId = (bucketId: string, itemId: string) => `scout-approve-${bucketId}-${itemId}`;

const inFlight = new Map<string, Promise<ApproveResult>>();

/**
 * Runs the owner bucket's steps on `item`; the call carries `user_approved` because it IS the owner's Approve click.
 * Resolves ok when the host reports `executed`, or `executing` with a running skill step (ok + `running`, the caller follows it with `watchRunningProposal`);
 * `partial`, `failed`, `executing` without a running skill, and `awaiting_approval` are failures.
 * Buckets with nothing to run on mail (no enabled steps, or only note/log-like steps), sample data, and a missing api
 * (no host in this screen) have nothing to execute: ok, and the caller marks the email done locally.
 */
type Args = { api?: ApproveRunApi; bucket?: Bucket; item: Item; sample?: boolean };
/** False when approving has nothing to execute (callers then mark the email done at once, synchronously). */
export const needsHostRun = (o: Pick<Args, "api" | "bucket" | "sample">): boolean =>
  !!o.api && !!o.bucket && !o.sample && enabledSteps(o.bucket).some(s => !NO_MAIL_ACTION.has(s.kind));

export function approveWithoutProposal(o: Args): Promise<ApproveResult> {
  const { api, bucket, item } = o;
  if (!api || !bucket || !needsHostRun(o)) return Promise.resolve({ ok: true });
  // Always the stable id: a Retry on a failed/partial proposal must reach the host's retry path (same id -> same proposal, only unfinished steps re-run). A fresh id would file a second proposal and re-run executed steps.
  const request_id = approveRequestId(bucket.id, item.id);
  const running = inFlight.get(request_id);
  if (running) return running;
  const p = run(api, bucket, item, request_id).finally(() => inFlight.delete(request_id));
  inFlight.set(request_id, p);
  return p;
}

async function run(api: ApproveRunApi, bucket: Bucket, item: Item, request_id: string): Promise<ApproveResult> {
  const fail = (error: string): ApproveResult => {
    console.error("scout.approve_exec_failed", { bucketId: bucket.id, itemId: item.id, error });
    return { ok: false, error };
  };
  try {
    const revision = await hostRevision(api, bucket.id);
    const r = await api.runItem({ bucket_id: bucket.id, revision, item_id: item.id, request_id, user_approved: true });
    if (r.needs_you) return fail(`Needs you: ${r.needs_you}`);
    // Baby monitor: the host only proposed; nothing ran, so the email must not be marked done.
    // Even with user_approved the host answered "held": the approval did not take, so this is a loud failure.
    if (r.awaiting_approval) {
      console.error("scout.approve_awaiting_after_user_approval", { bucketId: bucket.id, itemId: item.id, heldReason: r.held_reason ?? null, proposalId: r.proposal?.id ?? null });
      return fail(`Waiting for your approval${r.held_reason ? ` (${r.held_reason})` : ""}: nothing ran yet.`);
    }
    if (!r.proposal) return fail(r.item_error ?? "The host returned no result");
    // `unchanged` (a repeated request id) is judged by the stored state like any other result: a failed or partial one is never success.
    const o = classifyProposal(r.proposal);
    if (o.kind === "done") return { ok: true };
    if (o.kind === "running") return { ok: true, running: { skill: o.skill, proposalId: r.proposal.id } };
    if (o.kind === "waiting_read") return { ok: true }; // approved: the steps that can run ran, the rest waits for the mail to be read
    return fail(o.error);
  } catch (e) {
    return fail(msg(e));
  }
}

/** The one reason shared by every failure, truncated; undefined when the reasons differ or are missing. */
export function sharedReason(reasons: string[], max = 160): string | undefined {
  const first = reasons[0]?.trim();
  if (!first || reasons.some(r => r.trim() !== first)) return undefined;
  return first.length > max ? `${first.slice(0, max - 1)}\u2026` : first;
}
export function bulkFailureText(failed: string[], reasons: string[]): string {
  const why = sharedReason(reasons);
  return `${failed.length} failed: ${failed.join(", ")}${why ? `. Reason: ${why}` : " (see the rows)"}`;
}
