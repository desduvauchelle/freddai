// Pure diff of two Scout snapshots into the notifications to show. No React, no host calls.
import type { ProposalView } from "../proposals/proposals-model";
import { ACTION_LABEL, isNoteProposal } from "../proposals/proposals-model";
import { isWaitingForReadResult, waitingForRead } from "../rules/run-log-model";
import type { NotifyRecord } from "../auto-api";
import { kindEnabled, type NotificationKind, type NotificationSettings } from "../../notifications/notifications";

/** Where a notification's "Open" button goes. */
export type ScoutNotifyTarget = "to_check" | "activity" | "sources" | { kind: "item"; itemId: string };
export interface ScoutNotification { kind: NotificationKind; title: string; body: string; key: string; target: ScoutNotifyTarget }

export type SyncOutcome =
  | { kind: "failed"; at: number; message: string }
  | { kind: "done"; syncedAt: number; executed: number; failedSources: { id: string; label: string; error: string }[]; /** Host-level sync errors with no inbox of their own (`errors` of the sync result). */ hostErrors?: string[] };

export interface ScoutSnapshotInput {
  /** False while Scout data, proposals or history are still loading, and always for sample data / outside the app. Nothing notifies from a not-ready snapshot. */
  ready: boolean;
  /** `note`: a Baby monitor note rewrite (item `note:<id>`), not an email. */
  pending: { id: string; bucketId: string; note?: boolean }[];
  failedSteps: { id: string; bucketId: string; stepId: string; stepLabel: string; error: string }[];
  /** Parked "only after read" steps whose read-state lookup failed. `id` carries the error text, so a changed text is a new entry; an entry that disappears (the check works again) is simply gone. */
  readErrors?: { id: string; bucketId: string; error: string }[];
  /** Latest finished sync; undefined until one finished. A running sync keeps the previous outcome. */
  sync?: SyncOutcome;
  /** Connected services / sources: `bad` means expired, failed or needs sign-in again. */
  services: { id: string; label: string; bad: boolean }[];
  bucketNames: Record<string, string>;
}
export interface ScoutSnapshot extends ScoutSnapshotInput {
  /** Every pending proposal id and failed-step key ever seen, so an id that vanishes and returns during a reload is not announced twice. */
  seen: ReadonlySet<string>;
}

export const clip = (text: string, max: number): string => { const t = text.trim().replace(/\s+/g, " "); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };

/** Builds the next snapshot, carrying the `seen` set forward. A not-ready snapshot never grows `seen`, so the first ready one is the baseline. */
export function nextSnapshot(prev: ScoutSnapshot | null, input: ScoutSnapshotInput): ScoutSnapshot {
  const seen = new Set(prev?.seen ?? []);
  if (input.ready) { for (const p of input.pending) seen.add(p.id); for (const f of input.failedSteps) seen.add(f.id); for (const e of input.readErrors ?? []) seen.add(e.id); }
  return { ...input, seen };
}

/** Proposals to the snapshot fields. Pending = state "pending"; failed steps = results with state "failed", once per proposal step. */
export function proposalFacts(proposals: ProposalView[]): Pick<ScoutSnapshotInput, "pending" | "failedSteps" | "readErrors"> {
  const pending: ScoutSnapshotInput["pending"] = [];
  const failedSteps: ScoutSnapshotInput["failedSteps"] = [];
  const readErrors: NonNullable<ScoutSnapshotInput["readErrors"]> = [];
  const byId = new Set<string>();
  for (const p of proposals) {
    if (byId.has(p.id)) continue;
    byId.add(p.id);
    if (p.state === "pending") pending.push({ id: p.id, bucketId: p.bucket_id, ...(isNoteProposal(p) ? { note: true } : {}) });
    // A run parked until the mail is read is not waiting for the owner (state "executing", never counted as pending); only a failed read-state lookup is news.
    if (waitingForRead(p)) for (const r of p.results) {
      if (isWaitingForReadResult(r) && r.error?.trim()) readErrors.push({ id: `${p.id}:${r.step_id}:readerr:${r.error.trim()}`, bucketId: p.bucket_id, error: r.error.trim() });
    }
    for (const r of p.results) {
      if (r.awaiting_approval) pending.push({ id: `${p.id}:${r.step_id}:await`, bucketId: p.bucket_id });
      if (r.state !== "failed") continue;
      const kind = p.actions.find(a => a.step_id === r.step_id)?.kind;
      failedSteps.push({ id: `${p.id}:${r.step_id}`, bucketId: p.bucket_id, stepId: r.step_id, stepLabel: kind ? ACTION_LABEL[kind] ?? kind : r.step_id, error: r.error?.trim() || "no error text" });
    }
  }
  return { pending, failedSteps, readErrors };
}

function bucketList(names: string[]): string {
  const uniq = [...new Set(names)];
  return uniq.length <= 3 ? uniq.join(", ") : `${uniq.slice(0, 3).join(", ")} and ${uniq.length - 3} more`;
}

export function deriveScoutNotifications(prev: ScoutSnapshot | null, next: ScoutSnapshot, settings: NotificationSettings): ScoutNotification[] {
  if (!prev || !prev.ready || !next.ready) return [];
  const out: ScoutNotification[] = [];
  const push = (n: ScoutNotification) => { if (kindEnabled(settings, n.kind)) out.push(n); };
  const nameOf = (id: string) => next.bucketNames[id] ?? prev.bucketNames[id] ?? "a bucket";

  const fresh = next.pending.filter(p => !prev.seen.has(p.id));
  if (fresh.length) {
    // The host refreshes ONE pending proposal per note in place (same id): `seen` already has it, so a refresh is not announced again.
    const notes = fresh.filter(p => p.note).length, emails = fresh.length - notes;
    const what = [emails ? `${emails} ${emails === 1 ? "email" : "emails"}` : "", notes ? `${notes} ${notes === 1 ? "note update" : "note updates"}` : ""].filter(Boolean).join(" and ");
    push({ kind: "scoutApprovalWaiting", title: "Scout", target: "to_check", key: `approval:${fresh.map(p => p.id).join(",")}`,
      body: `${what} waiting for approval in ${bucketList(fresh.map(p => nameOf(p.bucketId)))}` });
  }

  for (const f of next.failedSteps) {
    if (prev.seen.has(f.id)) continue;
    push({ kind: "scoutActionFailed", title: "A Scout action failed", target: "activity", key: `failed:${f.id}`, body: `${nameOf(f.bucketId)} · ${f.stepLabel}: ${clip(f.error, 140)}` });
  }

  // One notification per new lookup error text, never per poll. Same failure category as a failed step (the same toggle).
  for (const e of next.readErrors ?? []) {
    if (prev.seen.has(e.id)) continue;
    push({ kind: "scoutActionFailed", title: "Couldn't check if this was read", target: "activity", key: `read-check:${e.id}`, body: `${nameOf(e.bucketId)} · ${clip(e.error, 160)}` });
  }

  const a = prev.sync, b = next.sync;
  if (b && b.kind === "failed" && !(a && a.kind === "failed")) {
    push({ kind: "scoutInflowFailed", title: "Checking mail failed", target: "activity", key: `sync-failed:${b.at}`, body: clip(b.message, 160) });
  }
  if (b && b.kind === "done") {
    const wasFailing = new Set(a && a.kind === "done" ? a.failedSources.map(s => s.id) : []);
    for (const s of b.failedSources) {
      if (!wasFailing.has(s.id)) push({ kind: "scoutInflowFailed", title: "Checking mail failed", target: "sources", key: `source-failed:${s.id}:${b.syncedAt}`, body: `${s.label}: ${clip(s.error, 140)}` });
    }
    // Same text again on the next sync (the host timer repeats it) is not news; a new text is.
    const hadHost = new Set(a && a.kind === "done" ? a.hostErrors ?? [] : []);
    const freshHost = (b.hostErrors ?? []).filter(e => !hadHost.has(e));
    if (freshHost.length) push({ kind: "scoutInflowFailed", title: "Checking mail failed", target: "activity", key: `sync-errors:${b.syncedAt}`, body: clip(freshHost.join("; "), 160) });
    const newRun = !a || a.kind !== "done" || a.syncedAt !== b.syncedAt;
    if (newRun && b.executed > 0) {
      push({ kind: "scoutAutoHandled", title: "Scout", target: "activity", key: `auto:${b.syncedAt}`, body: `Scout handled ${b.executed} ${b.executed === 1 ? "email" : "emails"} automatically` });
    }
  }

  const before = new Map(prev.services.map(s => [s.id, s]));
  for (const s of next.services) {
    const old = before.get(s.id);
    if (old && !old.bad && s.bad) push({ kind: "scoutSourceDisconnected", title: "An email account needs reconnecting", target: "sources", key: `disconnected:${s.id}`, body: `${s.label} needs to be reconnected` });
  }
  return out;
}

/** Stable key of a batch of Notify-me records, from the sorted record ids. */
export const bucketNotifyKey = (records: NotifyRecord[]): string => `bucket-notify:${records.map(r => r.id).sort().join(",")}`;

/**
 * Notify-me records to notifications. One record: sender + subject, opens that item. More than one in the same batch: ONE grouped
 * notification (rate limit for bursts) that opens the to-check view. Empty when the kind is switched off.
 */
export function deriveBucketNotifications(records: NotifyRecord[], settings: NotificationSettings): ScoutNotification[] {
  if (!records.length || !kindEnabled(settings, "scoutBucketNotify")) return [];
  const key = bucketNotifyKey(records);
  if (records.length === 1) {
    const r = records[0];
    return [{ kind: "scoutBucketNotify", title: clip(r.sender, 80) || "Scout", body: clip(r.subject, 160) || "(no subject)", key, target: { kind: "item", itemId: r.item_id } }];
  }
  const lines = records.slice(0, 3).map(r => `${clip(r.sender, 40) || "Unknown"}: ${clip(r.subject, 70) || "(no subject)"}`);
  const more = records.length - 3;
  return [{ kind: "scoutBucketNotify", title: `Scout: ${records.length} emails`, body: [...lines, ...(more > 0 ? [`and ${more} more`] : [])].join("\n"), key, target: "to_check" }];
}
