import type { NotePass, Proposal } from "../auto-api";
import { syncErrorText, type SyncUi } from "../inflow/sync";
import { ACTION_LABEL, isNoteProposal, noteProposalContent, stepSummary } from "../proposals/proposals-model";
import { evid, howRan, notRunReason, notePassView, resultOutcome, stepKindOf, waitingForOwner, waitingForRead, WAITING, WAITING_READ } from "../rules/run-log-model";
import { sourceDisplayName } from "../source-display";
import { inboxMatchesSource } from "../inbox-filter";
import { proposalBelongsToBucketInbox } from "../model";
import type { Bucket, Item, Source } from "../types";

/** One step of what Scout did, with where it stands. */
export type StepState = "pending" | "approved" | "running" | "waiting_read" | "done" | "failed" | "skipped" | "undone";
export interface ActivityStep { id: string; label: string; state: StepState; /** Non-error detail (an unsubscribe that was not possible). */ note?: string; /** One human line of what the step did or will do ("Snoozed until Mon, Dec 14, 9:00 AM"). */ summary?: string }

export type ActivityKind = "proposal" | "note" | "sync";
export interface ActivityRow {
  id: string;
  kind: ActivityKind;
  at: number;
  bucketId?: string;
  bucketName: string;
  /** Mailbox the item came from ("Gmail · me@x.com", or the user's nickname). */
  sourceLabel?: string;
  /** The inbox of the row: the item's own `sourceId`; with no item, the bucket's inbox only when it has exactly one. Absent = the row has no inbox (it shows only under "All"). */
  sourceId?: string;
  sender?: string;
  subject?: string;
  /** "Automatic", "Manual run", "Waiting for your OK"... */
  how: string;
  steps: ActivityStep[];
  /** Full error texts, never truncated. Empty means no failure. */
  errors: string[];
  /** True while the row waits for approval or is still running. */
  waiting: boolean;
}

export interface ActivityInput {
  proposals: readonly Proposal[];
  passes: readonly NotePass[];
  buckets: readonly Bucket[];
  items: readonly Item[];
  sources: readonly Source[];
  sync?: SyncUi;
  /** When the sync in `sync` finished or failed (the SyncUi of a failure carries no time). */
  syncAt?: number;
  /** The inbox filter: "all" (default) or one source id. Rows of other inboxes are left out; rows with no inbox show only under "all". */
  inbox?: string;
}

/** A logged NotePass records no origin (no request id, no manual flag), so a manual Run now and an automatic pass after a sync cannot be told apart: stay neutral. */
const NOTE_PASS_HOW = "Note pass";
const labelOf = (kind: string) => ACTION_LABEL[kind] ?? kind;

function howOf(p: Proposal): string {
  // held_reason is only the explanation while waiting: the host leaves it on executed proposals.
  if (waitingForRead(p)) return WAITING_READ; // parked until the mail is read: nothing for the owner to approve
  const notRun = notRunReason(p); // the deferral ended without running: say why, never "needs approval"
  if (notRun) return notRun;
  if (WAITING.has(p.state)) return "Waiting for your OK";
  return howRan(p).replace("Baby monitor · approved", "Baby monitor, approved");
}

/** Steps and errors of one proposal; the per-result rules are shared with the per-bucket RunLog (rules/run-log-model.ts). */
function proposalSteps(p: Proposal): { steps: ActivityStep[]; errors: string[] } {
  if ((WAITING.has(p.state) && !waitingForRead(p) && !waitingForOwner(p)) || p.results.length === 0) {
    const state: StepState = p.state === "executing" ? "running" : p.state === "approved" ? "approved" : WAITING.has(p.state) ? "pending" : "skipped";
    const steps = p.actions.map(a => ({ id: a.step_id, label: labelOf(a.kind), state, ...(stepSummary(a) ? { summary: stepSummary(a) } : {}) }));
    const errors = p.state === "failed" ? [p.stop_reason ?? p.held_reason ?? "The run failed and the host gave no reason."] : [];
    return { steps: errors.length ? steps.map(s => ({ ...s, state: "failed" as const })) : steps, errors };
  }
  const steps: ActivityStep[] = [];
  const errors: string[] = [];
  for (const r of p.results) {
    const label = labelOf(stepKindOf(p, r.step_id));
    const o = resultOutcome(r, stepKindOf(p, r.step_id), p.undone_at);
    const sum = o.state === "done" ? stepSummary(p.actions.find(a => a.step_id === r.step_id) ?? { kind: stepKindOf(p, r.step_id), args: null }, r) : undefined;
    steps.push({ id: r.step_id, label, state: o.state, ...(o.note ? { note: o.note } : {}), ...(sum ? { summary: sum } : {}) });
    if (o.error) errors.push(`${label}: ${o.error}`);
  }
  if (p.state === "failed" && !errors.length) errors.push(p.stop_reason ?? p.held_reason ?? "The run failed and the host gave no reason.");
  return { steps, errors };
}

function syncRow(sync: SyncUi, at: number, sources: readonly Source[], inbox = "all"): ActivityRow | undefined {
  // A sync is not one inbox's: with an inbox picked only its own part is shown (its step and its error), and nothing while syncing or after a failure with no per-inbox detail.
  if (inbox !== "all" && sync.phase !== "done") return undefined;
  const name = (id: string) => { const s = sources.find(x => x.id === id); return s ? sourceDisplayName(s) : id; };
  const base = { id: "sync-latest", kind: "sync" as const, at, bucketName: "Inflow sync", how: "Mail sync", waiting: false };
  if (sync.phase === "syncing") return { ...base, how: "Mail sync running", steps: [{ id: "sync", label: "Sync mail", state: "running" }], errors: [], waiting: true };
  if (sync.phase === "failed") return { ...base, steps: [{ id: "sync", label: "Sync mail", state: "failed" }], errors: [sync.message] };
  const { result } = sync;
  const mine = inbox === "all" ? result.sources : result.sources.filter(s => s.sourceId === inbox);
  if (inbox !== "all" && !mine.length) return undefined;
  const steps: ActivityStep[] = mine.map(s => ({ id: s.sourceId, label: `${name(s.sourceId)}${s.error ? "" : `: ${s.newItems} new`}`, state: s.error ? "failed" : "done" }));
  const errors = [
    ...mine.filter(s => s.error).map(s => `${name(s.sourceId)}: ${s.error}`),
    ...(inbox !== "all" ? [] : [
      ...(result.classifier?.error ? [`Bucket classifier (${result.classifier.model}): ${result.classifier.error}`] : []),
      ...(result.errors ?? []).map(syncErrorText),
    ]),
  ];
  return { ...base, at: result.syncedAt || at, ...(inbox === "all" ? { subject: `${result.matched} matched · ${result.proposed} proposed · ${result.executed} executed` } : {}), steps, errors };
}

/** Everything Scout did across all buckets, newest first: proposals (runs), note passes, and the latest mail sync. */
export function buildActivity(input: ActivityInput): ActivityRow[] {
  const { buckets, items, sources } = input;
  const inbox = input.inbox ?? "all";
  const soleInbox = (bucketId: string): string | undefined => { const ids = buckets.find(b => b.id === bucketId)?.sourceIds ?? []; return ids.length === 1 ? ids[0] : undefined; };
  const bucketName = (id: string) => buckets.find(b => b.id === id)?.name ?? "Deleted bucket";
  const rows: ActivityRow[] = [];
  for (const p of input.proposals) {
    const it = items.find(i => i.id === p.item_id);
    // The inbox comes from the item, never from the bucket alone (a bucket can cover several inboxes); with no item only a one-inbox bucket is unambiguous.
    const sourceId = it ? it.sourceId : soleInbox(p.bucket_id);
    const owner = buckets.find(b => b.id === p.bucket_id);
    if (owner && !proposalBelongsToBucketInbox(owner, p, it)) continue; // one inbox per bucket: never show another account's mail under it
    if (!inboxMatchesSource(inbox, sourceId)) continue;
    const src = sourceId ? sources.find(s => s.id === sourceId) : undefined;
    const { steps, errors } = proposalSteps(p);
    rows.push({
      id: `p-${p.id}`, kind: "proposal", at: p.created_at, ...(sourceId ? { sourceId } : {}), bucketId: p.bucket_id, bucketName: bucketName(p.bucket_id), sourceLabel: src ? sourceDisplayName(src) : undefined,
      ...(isNoteProposal(p)
        ? { sender: "Note update", subject: `Proposed note update${noteProposalContent(p).summary ? `: ${noteProposalContent(p).summary}` : ""}` }
        : { sender: it ? (it.from?.name ?? it.from?.email ?? "Unknown sender") : (evid(p, "From") ?? "Unknown sender"), subject: it?.title ?? evid(p, "Subject") ?? p.item_id }),
      how: howOf(p), steps, errors, waiting: WAITING.has(p.state),
    });
  }
  for (const n of input.passes) {
    const v = notePassView(n, input.proposals);
    const sourceId = soleInbox(n.bucket_id);
    if (!inboxMatchesSource(inbox, sourceId)) continue;
    const src = sourceId ? sources.find(s => s.id === sourceId) : undefined;
    rows.push({
      id: `n-${n.thread}-${n.at}`, kind: "note", at: n.at, ...(sourceId ? { sourceId } : {}), bucketId: n.bucket_id, bucketName: bucketName(n.bucket_id), sourceLabel: src ? sourceDisplayName(src) : undefined,
      subject: v.text, how: v.state === "waiting" ? "Waiting for your OK" : NOTE_PASS_HOW,
      steps: [{ id: n.step_id, label: "Update note", state: v.state === "updated" || v.state === "approved" ? "done" : v.state === "waiting" ? "pending" : "skipped" }], errors: [], waiting: v.state === "waiting",
    });
  }
  const sync = input.sync ? syncRow(input.sync, input.syncAt ?? 0, sources, inbox) : undefined;
  if (sync) rows.push(sync);
  return rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
}

export interface ActivityFilter { errorsOnly: boolean; bucketId: string; query: string }
export const NO_FILTER: ActivityFilter = { errorsOnly: false, bucketId: "", query: "" };

export function filterActivity(rows: readonly ActivityRow[], f: ActivityFilter): ActivityRow[] {
  const q = f.query.trim().toLowerCase();
  return rows.filter(r => {
    if (f.errorsOnly && !r.errors.length) return false;
    if (f.bucketId && r.bucketId !== f.bucketId) return false;
    if (!q) return true;
    const hay = [r.bucketName, r.sourceLabel, r.sender, r.subject, r.how, ...r.steps.flatMap(s => [s.label, s.state, s.note, s.summary]), ...r.errors];
    return hay.some(x => x?.toLowerCase().includes(q));
  });
}

/** The line at the top of the page: when and where Scout last acted, and how many rows carry an error. */
export function activitySummary(rows: readonly ActivityRow[]): { last?: { at: number; bucketName: string }; errorCount: number } {
  const last = rows.find(r => r.kind !== "sync" && !r.waiting) ?? rows[0];
  return { last: last && { at: last.at, bucketName: last.bucketName }, errorCount: rows.filter(r => r.errors.length > 0).length };
}
