/**
 * The run logic shared by "Run now" (rules/RunNow.tsx) and "Add to bucket" (item/AddToBucket.tsx):
 * note pass first (one agent run per "Keep a note updated" step), then `scout_auto_run_item` per email.
 * No React here; callers feed the progress callbacks into their own state.
 */
import type { Proposal, ScoutAutoApi } from "../auto-api";
import type { Bucket, Item, Source } from "../types";
import { runNotePass } from "./note-pass";
import { itemBelongsToBucketInbox } from "../model";
import { isWaitingForReadResult, STEP_WAITS_READ } from "./run-log-model";

export const VERB: Record<string, string> = { archive: "archived", unsubscribe: "unsubscribed", label: "labelled", draft_reply: "drafted", create_task: "turned into tasks" };
/** Steps `scout_auto_run_item` skips: there is no per-email host action for them. */
export const NO_MAIL_ACTION = new Set(["read_thread", "match_issue", "log", "notify", "snooze", "update_note"]);
/** Steps that put mail on its way to other people. Never run without an explicit click. */
export const SENDING_KINDS = new Set(["send", "forward", "reply_send", "reply-send"]);
/** States a step result leaves behind once the host is done with it. */
const TERMINAL_STEP_STATES = new Set(["executed", "failed", "unsupported", "skipped", "undone"]);
/** Still moving: not terminal, and not parked until the mail is read (that wait ends when the owner reads the mail, never by polling here). */
const stillRunning = (s: Proposal["results"][number]): boolean => !TERMINAL_STEP_STATES.has(s.state) && !isWaitingForReadResult(s);
const skillNameOf = (bucket: Bucket, p: Proposal, stepId: string) => {
  const a = p.actions.find(x => x.step_id === stepId);
  const fromArgs = (a?.args as { skill?: unknown } | null | undefined)?.skill;
  return (typeof fromArgs === "string" && fromArgs) || bucket.steps.find(x => x.id === stepId)?.skillName || "Skill";
};
/** The bucket file's current revision on the host; throws when the host does not know the bucket. */
export async function hostRevision(api: Pick<ScoutAutoApi, "state">, bucketId: string): Promise<string> {
  const row = (await api.state()).buckets.find(b => b.bucket_id === bucketId);
  if (!row) throw new Error("The host does not have this bucket yet. Save it first.");
  return row.current_revision;
}
export const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const senderOf = (i: Item) => i.from?.name ?? i.from?.email ?? "Unknown sender";

/** `awaiting`: a Baby monitor proposal was created and nothing ran; it waits for the owner's approval. */
export type Row = { itemId: string; sender: string; subject: string; kind: "ok" | "warn" | "error"; lines: string[]; proposal?: Proposal; awaiting?: boolean };
export const AWAITING_LINE = "Waiting for your approval";
/** True when the bucket's host mode is Baby monitor (`training`): a manual run only proposes. */
export const isTrainingBucket = (auto: unknown, bucketId: string): boolean => (auto as { buckets?: Record<string, { mode?: string } | undefined> } | undefined)?.buckets?.[bucketId]?.mode === "training";
/** `awaiting`: Baby monitor, the note was not written; its update waits for the owner's approval in the to-check list. */
export type NoteLine = { text: string; tone: "ok" | "error" | "warn"; awaiting?: boolean };
export type RunProgress =
  | { name: "starting" }
  /** `step` is 1-based among the note steps; `emails` is how many emails the note reads. */
  | { name: "note"; step: number; of: number; title: string; emails: number }
  /** `current` is the email being run right now (absent once the last one finished). */
  | { name: "running"; done: number; total: number; current?: { itemId: string; sender: string; subject: string } };

/** Bucket ids with a run in flight: a second start for the same bucket is refused (double click, two panels). */
const inFlight = new Set<string>();
/** Test hook: forget runs left pending by an unmounted test. */
export const resetRunGuardForTests = () => inFlight.clear();
/** Shared with the automatic note pass (rules/auto-note-pass.ts): false when a run is already in flight on this bucket. */
export function tryLockBucket(id: string): boolean {
  if (inFlight.has(id)) return false;
  inFlight.add(id);
  return true;
}
export const unlockBucket = (id: string) => { inFlight.delete(id); };
/** The mail account an item was read from (its source's account), the one that reads thread bodies for a note pass. */
export const mailAccountOf = (it: Item, sources: Source[]): string | undefined => sources.find(s => s.id === it.sourceId)?.account;

export const enabledSteps = (b: Bucket) => b.steps.filter(s => s.enabled !== false);
export const sendingSteps = (b: Bucket) => enabledSteps(b).filter(s => SENDING_KINDS.has(s.kind));
export const stepKind = (bucket: Bucket, p: Proposal | undefined, stepId: string) => p?.actions.find(a => a.step_id === stepId)?.kind ?? bucket.steps.find(s => s.id === stepId)?.kind ?? stepId;

export interface RunBucketOptions {
  api: ScoutAutoApi;
  bucket: Bucket;
  targets: Item[];
  /** Mail accounts of the targets (first one reads thread bodies for the note pass). */
  accounts: string[];
  /** Prefix of the structured console.error events. */
  logPrefix?: string;
  /** Poll interval / give-up time while a skill step is still running. */
  pollMs?: number;
  skillTimeoutMs?: number;
  onProgress?(p: RunProgress): void;
  onNoteLines?(lines: NoteLine[]): void;
  onRows?(rows: Row[]): void;
}
export type RunBucketResult =
  /** The host does not know the bucket; nothing ran. */
  | { started: false; error: string }
  | { started: true; rows: Row[]; noteLines: NoteLine[]; error?: string };

export async function runBucketOnItems(o: RunBucketOptions): Promise<RunBucketResult> {
  const { api, bucket, targets, accounts } = o;
  const log = o.logPrefix ?? "scout-run-now";
  if (!tryLockBucket(bucket.id)) {
    console.error(`${log}.already_running`, { bucketId: bucket.id });
    return { started: false, error: "This bucket is already running. Wait for it to finish." };
  }
  try { return await runGuarded(o, log); } finally { unlockBucket(bucket.id); }
}

async function runGuarded(o: RunBucketOptions, log: string): Promise<RunBucketResult> {
  const { api, bucket, targets, accounts } = o;
  const steps = enabledSteps(bucket);
  const noteSteps = steps.filter(s => s.kind === "update_note");
  const hasMailSteps = steps.some(s => !NO_MAIL_ACTION.has(s.kind));
  o.onProgress?.({ name: "starting" });
  let revision: string;
  try {
    revision = await hostRevision(api, bucket.id);
  } catch (e) {
    console.error(`${log}.state_failed`, { bucketId: bucket.id, message: msg(e) });
    return { started: false, error: msg(e) };
  }
  const clickId = Date.now().toString(36);
  const out: Row[] = [];
  const noteLines: NoteLine[] = [];
  let error: string | undefined;
  // Note pass first: ONE agent run per note step over all the emails of this run.
  if (noteSteps.length) {
    for (const [si, step] of noteSteps.entries()) {
      o.onProgress?.({ name: "note", step: si + 1, of: noteSteps.length, title: step.noteTitle?.trim() || bucket.name, emails: targets.length });
      try {
        const r = await runNotePass({ api, bucket, step, items: targets, account: accounts[0], clickId });
        const title = r.pass.title;
        if (r.pass.awaiting_approval) noteLines.push({ text: `Proposed an update to note "${title}": the note changes only when you approve it${r.pass.summary ? ` (${r.pass.summary})` : ""}`, tone: "ok", awaiting: true });
        else noteLines.push({ text: r.pass.changed ? `Note "${title}" updated${r.pass.summary ? `: ${r.pass.summary}` : ""}` : `Note "${title}" unchanged${r.pass.summary ? `: ${r.pass.summary}` : ""}`, tone: "ok" });
        for (const w of r.warnings) noteLines.push({ text: w, tone: "warn" });
      } catch (e) {
        console.error(`${log}.note_failed`, { bucketId: bucket.id, stepId: step.id, message: msg(e) });
        noteLines.push({ text: `Note "${step.noteTitle?.trim() || bucket.name}" was NOT updated: ${msg(e)}${hasMailSteps ? " The mail steps still ran." : ""}`, tone: "error" });
      }
      o.onNoteLines?.([...noteLines]);
    }
  }
  const mailTargets = hasMailSteps ? targets : [];
  o.onProgress?.({ name: "running", done: 0, total: mailTargets.length });
  for (const [idx, it] of mailTargets.entries()) {
    const base = { itemId: it.id, sender: senderOf(it), subject: it.title };
    o.onProgress?.({ name: "running", done: idx, total: mailTargets.length, current: { itemId: it.id, sender: base.sender, subject: base.subject } });
    try {
      const r = await api.runItem({ bucket_id: bucket.id, revision, item_id: it.id, request_id: `scout-run-${bucket.id}-${it.id}-${clickId}` });
      if (r.needs_you) out.push({ ...base, kind: "warn", lines: [`Needs you: ${r.needs_you}`] });
      else if (r.awaiting_approval) out.push({ ...base, kind: "warn", awaiting: true, lines: [AWAITING_LINE], ...(r.proposal ? { proposal: r.proposal } : {}) });
      else if (r.proposal) {
        let proposal = r.proposal;
        // A use_skill step runs in its own agent thread: follow the proposal until every step is terminal.
        if (proposal.results.some(stillRunning)) {
          const stop = Date.now() + (o.skillTimeoutMs ?? 30 * 60_000);
          while (proposal.results.some(stillRunning) && Date.now() < stop) {
            await new Promise(res => setTimeout(res, o.pollMs ?? 2000));
            try { proposal = (await api.runStatus(proposal.id)).proposal; }
            catch (e) { console.error(`${log}.run_status_failed`, { bucketId: bucket.id, itemId: it.id, message: msg(e) }); break; }
          }
        }
        const lines: string[] = []; let kind: Row["kind"] = "ok";
        for (const s of proposal.results) {
          const k = stepKind(bucket, proposal, s.step_id);
          if (isWaitingForReadResult(s)) lines.push(`… ${k}: ${STEP_WAITS_READ}`);
          else if (k === "use_skill") {
            const name = skillNameOf(bucket, proposal, s.step_id);
            if (s.state === "executed") lines.push(`✓ ${name} skill done`);
            else if (s.state === "failed") { lines.push(`✗ ${name} skill: ${s.error ?? "failed"}`); kind = "error"; }
            else if (stillRunning(s)) { lines.push(`${name} skill running`); if (kind === "ok") kind = "warn"; }
          }
          else if (s.state === "executed") lines.push(`✓ ${VERB[k] ?? k}`);
          else if (s.state === "failed" && k === "unsubscribe") { lines.push(`⚠ unsubscribe not possible${s.error ? ` (${s.error})` : ""}`); if (kind === "ok") kind = "warn"; }
          else if (s.state === "failed") { lines.push(`✗ ${k}: ${s.error ?? "failed"}`); kind = "error"; }
          else if (s.state === "unsupported") { lines.push(`✗ ${k}: not supported for this mailbox`); kind = "error"; }
        }
        out.push({ ...base, kind, lines, proposal });
      } else out.push({ ...base, kind: "error", lines: [`✗ ${r.item_error ?? "The host returned no result"}`] });
    } catch (e) {
      const m = msg(e);
      console.error(`${log}.item_failed`, { bucketId: bucket.id, itemId: it.id, message: m });
      out.push({ ...base, kind: "error", lines: [`✗ ${m}`] });
      if (m.includes("Bucket changed since you reviewed it")) { error = m; o.onRows?.([...out]); break; }
    }
    o.onRows?.([...out]); o.onProgress?.({ name: "running", done: idx + 1, total: mailTargets.length });
  }
  return { started: true, rows: out, noteLines, error };
}

/** Statuses that mean the email is already dealt with: a run skips it. */
export const DONE_STATUSES = new Set(["handled", "done", "ignored"]);
/** `gone`: the example is no longer in the loaded inbox (the user dealt with it by hand); `handled`: it is in the inbox but already settled. Neither is an error. */
export type SkipCode = "gone" | "handled";
export type Skipped = { itemId: string; sender: string; subject: string; code: SkipCode; reason: string };
export type RunScope = { targets: Item[]; skipped: Skipped[]; /** Why the steps would do nothing per email, if so. */ stepsNote?: string };

/** Which positive examples Run now will touch, and in plain words why each other one (and the steps, if they can't act on an email) won't. */
export function explainRunScope(bucket: Bucket, items: Item[]): RunScope {
  const byId = new Map(items.map(i => [i.id, i]));
  const targets: Item[] = []; const skipped: Skipped[] = [];
  const steps = enabledSteps(bucket);
  // A note-only bucket (no step that acts on a single email) is run on every open email triage already filed in it, not only on its examples:
  // the note is a digest of the whole bucket. Buckets with mail steps stay on their examples so Run now never archives/unsubscribes more than the user showed it.
  const noteOnly = steps.some(s => s.kind === "update_note") && steps.every(s => NO_MAIL_ACTION.has(s.kind));
  const positive = [...(bucket.examples?.positive ?? [])];
  if (noteOnly) for (const it of items) if (it.ownerBucketId === bucket.id && itemBelongsToBucketInbox(bucket, it) && !positive.includes(it.id) && !DONE_STATUSES.has(it.status)) positive.push(it.id);
  for (const id of positive) {
    const it = byId.get(id);
    // One inbox per bucket: an example from another account is never run (and never listed).
    if (it && !itemBelongsToBucketInbox(bucket, it)) continue;
    if (!it) skipped.push({ itemId: id, sender: "Unknown sender", subject: id, code: "gone", reason: "no longer in your inbox (it is not in the loaded inbox any more)" });
    else if (DONE_STATUSES.has(it.status)) skipped.push({ itemId: id, sender: senderOf(it), subject: it.title, code: "handled", reason: `already handled (status "${it.status}")` });
    else targets.push(it);
  }
  let stepsNote: string | undefined;
  if (!positive.length) stepsNote = "This bucket has no positive example emails to run on.";
  else if (!steps.length) stepsNote = "This bucket has no enabled steps. Add a step such as Label it or Archive it.";
  else if (!steps.some(s => !NO_MAIL_ACTION.has(s.kind)) && !steps.some(s => s.kind === "update_note")) {
    stepsNote = `Its steps (${steps.map(s => s.label || s.kind).join(", ")}) do nothing to a single email when run by hand. Add a step like Label it, Archive it or Draft a reply to see an effect.`;
  }
  return { targets, skipped, stepsNote };
}
