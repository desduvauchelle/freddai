import { isCarriedOver } from "@freddai/shared/agent/types";
import { scoutOriginKind, type ScoutOriginKind } from "../../../scoutThreads";
import { automaticBucketThread, hiddenFromDashboard, type BucketScheduleSource } from "../../../scoutBucketThreads";

/** The fields of a host session the Conversations view reads. The desktop `Session` and the phone's snapshot sessions both fit. */
export interface ConversationSession {
  id: string;
  title?: string;
  project?: string;
  status: string;
  updated?: number;
  pending?: unknown;
  deleted_at?: number | null;
  origin?: { kind?: string | null } | string | null;
  /** The schedule that started the thread; with `schedules` it identifies Scout-bucket poll threads. */
  schedule_id?: string | null;
  error?: string | null;
  summary?: { last_assistant_text?: string | null; user_message_count?: number | null } | null;
  messages?: readonly { role: string; text: string; origin?: string }[] | null;
}

export type ConversationKind = ScoutOriginKind | "bucket_schedule";
export type ConversationKindLabel = "Run" | "Skill" | "Schedule";
export interface ConversationRow {
  id: string; title: string; project: string; kind: ConversationKind; kindLabel: ConversationKindLabel; status: string; updated: number;
  /** Scout bucket a schedule poll thread works for (`kind` "bucket_schedule" only). */
  bucketId?: string;
  /** A finished poll that found nothing ("No important updates."): the view collapses these behind one toggle per bucket. */
  quiet?: boolean;
}

export const KIND_LABELS: Record<ScoutOriginKind, "Run" | "Skill"> = { scout_run: "Run", scout_skill: "Skill" };

/** The thread list's status vocabulary: a carried-over or pending request is "waiting" (Needs you). */
export function conversationStatus(s: Pick<ConversationSession, "status" | "pending">): string {
  return isCarriedOver(s.pending) || (s.pending && s.status !== "done" && s.status !== "failed") ? "waiting" : s.status;
}

/**
 * Scout automation threads, newest activity first: threads Scout started (runs, skills) and threads of a cron schedule that polls a
 * Scout bucket (`schedules` identify them). Deleted threads are left out. Quiet finished polls are flagged `quiet`.
 */
export function conversationRows(sessions: readonly ConversationSession[] | undefined, schedules?: BucketScheduleSource): ConversationRow[] {
  const rows: ConversationRow[] = [];
  for (const s of sessions ?? []) {
    if (s.deleted_at) continue;
    const base = { id: s.id, title: s.title?.trim() || "Untitled thread", project: s.project ?? "", status: conversationStatus(s), updated: s.updated ?? 0 };
    const kind = scoutOriginKind(s);
    if (kind) { rows.push({ ...base, kind, kindLabel: KIND_LABELS[kind] }); continue; }
    const auto = automaticBucketThread(s, schedules);
    if (auto?.kind !== "bucket_schedule") continue;
    const running = s.status === "starting" || s.status === "running";
    rows.push({ ...base, kind: "bucket_schedule", kindLabel: "Schedule", bucketId: auto.bucketId, quiet: !running && hiddenFromDashboard(s, schedules) });
  }
  return rows.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
}

/** The quiet polls grouped by bucket, biggest group first, with the bucket's name (the id when the bucket is unknown). */
export function quietGroups(rows: readonly ConversationRow[], buckets: readonly { id: string; name: string }[] = []): { bucketId: string; name: string; rows: ConversationRow[] }[] {
  const groups = new Map<string, ConversationRow[]>();
  for (const r of rows) if (r.quiet && r.bucketId) groups.set(r.bucketId, [...(groups.get(r.bucketId) ?? []), r]);
  return [...groups].map(([bucketId, list]) => ({ bucketId, name: buckets.find(b => b.id === bucketId)?.name ?? bucketId, rows: list }))
    .sort((a, b) => b.rows.length - a.rows.length || a.bucketId.localeCompare(b.bucketId));
}

/**
 * Which inbox each automation thread worked on, by thread id. A thread has no inbox of its own, so it is traced through what started it:
 * a run's proposal (`run_thread`) or a skill step of one (`results[].evidence.thread`) -> that proposal's ITEM -> the item's `sourceId`; a note pass
 * (`thread`) -> its bucket, only when the bucket covers exactly one inbox. A thread that cannot be traced is absent (it shows only under "All").
 */
export function threadInboxes(input: {
  proposals: readonly { item_id: string; run_thread: string | null; results?: readonly { evidence?: { thread?: string } & Record<string, unknown> }[] }[];
  passes: readonly { thread: string; bucket_id: string }[];
  items: readonly { id: string; sourceId: string }[];
  buckets: readonly { id: string; sourceIds: readonly string[] }[];
}): Map<string, string> {
  const out = new Map<string, string>();
  const sourceOfItem = new Map(input.items.map(i => [i.id, i.sourceId] as const));
  for (const p of input.proposals) {
    const src = sourceOfItem.get(p.item_id);
    if (!src) continue;
    if (p.run_thread) out.set(p.run_thread, src);
    for (const r of p.results ?? []) if (typeof r.evidence?.thread === "string") out.set(r.evidence.thread, src);
  }
  for (const n of input.passes) {
    const ids = input.buckets.find(b => b.id === n.bucket_id)?.sourceIds ?? [];
    if (ids.length === 1 && !out.has(n.thread)) out.set(n.thread, ids[0]!);
  }
  return out;
}
