/**
 * The automatic "Keep a note updated" pass after a mail sync (docs/scout-notes.md "Automatic pass after a sync").
 * No React. For every activated bucket with an enabled `update_note` step, the emails the bucket owns that no logged
 * pass has covered yet go through the SAME `runNotePass` as a manual Run now (one restricted agent run per step).
 * No targets = no agent run. Failures are logged and returned (never swallowed) and the same items are not retried
 * automatically again in this app session.
 */
import type { NotePass, ScoutAutoApi } from "../auto-api";
import type { Bucket, BucketStep, Item } from "../types";
import { runNotePass } from "./note-pass";
import { enabledSteps, msg, tryLockBucket, unlockBucket } from "./run-bucket";

/** Never more than this many emails in one automatic pass (first-run backfill guard): the most recent ones. */
export const MAX_AUTO_NOTE_ITEMS = 25;

/**
 * `awaitingApproval`: Baby monitor. The note was not written; the host filed (or refreshed) the one pending proposal `proposalId` and the owner approves it in the to-check list.
 * That is a normal outcome: `changed` is false and there is no `error`.
 */
export interface AutoNoteResult { bucketId: string; stepId: string; title: string; changed: boolean; summary?: string; error?: string; warnings: string[]; awaitingApproval?: boolean; proposalId?: string }
export interface AutoNoteLog { info(event: string, data: unknown): void; error(event: string, data: unknown): void }
const consoleLog: AutoNoteLog = { info: (e, d) => console.info(e, d), error: (e, d) => console.error(e, d) };

const stepTitle = (b: Bucket, s: BucketStep) => s.noteTitle?.trim() || b.name;
const key = (bucketId: string, stepId: string, itemId: string) => `${bucketId}\u0000${stepId}\u0000${itemId}`;

/** Items that failed an automatic pass this session: not retried until a new email changes the target list. */
const failedItems = new Set<string>();
/** Items a successful pass of this session covered even if the agent did not echo `item_ids` into the pass log. */
const coveredItems = new Set<string>();
let roundRunning = false;
/** Test hook. */
export const resetAutoNotePassesForTests = () => { failedItems.clear(); coveredItems.clear(); roundRunning = false; };

/** The `update_note` steps that would be kept up to date automatically: a real, enabled bucket with an enabled note step. */
export const autoNoteSteps = (b: Bucket): BucketStep[] => (b.suggested || b.enabled === false ? [] : enabledSteps(b).filter(s => s.kind === "update_note"));

/**
 * Emails the bucket owns that no logged pass of this bucket+step has covered, oldest first, capped to the 25 most recent.
 * Status is NOT filtered: an email the bucket already archived still belongs in the note.
 */
export function autoNoteTargets(bucket: Bucket, step: BucketStep, items: Item[], passes: NotePass[]): { targets: Item[]; pending: number } {
  const covered = new Set<string>();
  for (const p of passes) if (p.bucket_id === bucket.id && p.step_id === step.id) for (const id of p.item_ids ?? []) covered.add(id);
  const pending = items
    .filter(i => i.ownerBucketId === bucket.id && i.type === "email" && !covered.has(i.id) && !coveredItems.has(key(bucket.id, step.id, i.id)))
    .sort((a, b) => b.receivedAt - a.receivedAt);
  return { targets: pending.slice(0, MAX_AUTO_NOTE_ITEMS).reverse(), pending: pending.length };
}

export interface AutoNoteOptions {
  api: Pick<ScoutAutoApi, "state" | "runNotePass" | "notePasses" | "listNotes">;
  buckets: Bucket[];
  items: Item[];
  /** Mail account that reads the thread bodies of an item (its source's account). */
  accountFor(item: Item): string | undefined;
  log?: AutoNoteLog;
  /** Poll interval / give-up time of each pass (tests). */
  pollMs?: number;
  timeoutMs?: number;
}

export async function runAutoNotePasses(o: AutoNoteOptions): Promise<AutoNoteResult[]> {
  const { api, items, accountFor } = o;
  const log = o.log ?? consoleLog;
  // Free path first: no host call unless some bucket has a note step AND owns at least one email.
  const owners = new Set(items.filter(i => i.type === "email" && i.ownerBucketId).map(i => i.ownerBucketId));
  const candidates = o.buckets.filter(b => autoNoteSteps(b).length > 0 && owners.has(b.id));
  if (!candidates.length) return [];
  if (roundRunning) { log.info("scout-auto-note.skipped_round_busy", { buckets: candidates.map(b => b.id) }); return []; }
  roundRunning = true;
  const results: AutoNoteResult[] = [];
  try {
    const active = new Set((await api.state()).buckets.filter(b => b.mode !== "draft" && !b.paused).map(b => b.bucket_id));
    for (const bucket of candidates) {
      if (!active.has(bucket.id)) continue;
      const passes = (await api.notePasses({ bucket_id: bucket.id })).passes;
      for (const step of autoNoteSteps(bucket)) {
        const { targets, pending } = autoNoteTargets(bucket, step, items, passes);
        if (!targets.length) continue;
        if (pending > targets.length) log.info("scout-auto-note.capped", { bucketId: bucket.id, stepId: step.id, pending, sent: targets.length, max: MAX_AUTO_NOTE_ITEMS });
        if (targets.every(t => failedItems.has(key(bucket.id, step.id, t.id)))) { log.info("scout-auto-note.skipped_failed_before", { bucketId: bucket.id, stepId: step.id, itemIds: targets.map(t => t.id) }); continue; }
        if (!tryLockBucket(bucket.id)) { log.info("scout-auto-note.skipped_busy", { bucketId: bucket.id, stepId: step.id }); continue; }
        const title = stepTitle(bucket, step);
        try {
          const r = await runNotePass({ api, bucket, step, items: targets, account: accountFor(targets[targets.length - 1]!), clickId: `auto-${Date.now().toString(36)}`, pollMs: o.pollMs, timeoutMs: o.timeoutMs });
          for (const t of targets) { coveredItems.add(key(bucket.id, step.id, t.id)); failedItems.delete(key(bucket.id, step.id, t.id)); }
          const awaiting = r.pass.awaiting_approval === true;
          results.push({ bucketId: bucket.id, stepId: step.id, title: r.pass.title || title, changed: awaiting ? false : r.pass.changed, summary: r.pass.summary ?? undefined, warnings: r.warnings, ...(awaiting ? { awaitingApproval: true, proposalId: r.pass.proposal_id } : {}) });
          log.info(awaiting ? "scout-auto-note.awaiting_approval" : "scout-auto-note.done", { bucketId: bucket.id, stepId: step.id, itemIds: targets.map(t => t.id), changed: awaiting ? false : r.pass.changed, proposalId: r.pass.proposal_id });
        } catch (e) {
          // The host refuses a pass on a paused bucket. The state read above already filters paused buckets, so this is a race (paused after the read): not a failure, and retried after the next sync.
          if (/paused/i.test(msg(e))) { log.info("scout-auto-note.skipped_paused", { bucketId: bucket.id, stepId: step.id, message: msg(e) }); continue; }
          const itemIds = targets.map(t => t.id);
          for (const id of itemIds) failedItems.add(key(bucket.id, step.id, id));
          log.error("scout-auto-note.failed", { bucketId: bucket.id, stepId: step.id, itemIds, message: msg(e) });
          results.push({ bucketId: bucket.id, stepId: step.id, title, changed: false, error: msg(e), warnings: [] });
        } finally {
          unlockBucket(bucket.id);
        }
      }
    }
  } finally {
    roundRunning = false;
  }
  return results;
}
