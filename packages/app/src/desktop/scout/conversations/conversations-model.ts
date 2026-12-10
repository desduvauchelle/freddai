import { isCarriedOver } from "@freddai/shared/agent/types";
import { scoutOriginKind, type ScoutOriginKind } from "../../../scoutThreads";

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
}

export interface ConversationRow { id: string; title: string; project: string; kind: ScoutOriginKind; kindLabel: "Run" | "Skill"; status: string; updated: number }

export const KIND_LABELS: Record<ScoutOriginKind, "Run" | "Skill"> = { scout_run: "Run", scout_skill: "Skill" };

/** The thread list's status vocabulary: a carried-over or pending request is "waiting" (Needs you). */
export function conversationStatus(s: Pick<ConversationSession, "status" | "pending">): string {
  return isCarriedOver(s.pending) || (s.pending && s.status !== "done" && s.status !== "failed") ? "waiting" : s.status;
}

/** Scout automation threads, newest activity first. Deleted threads are left out. */
export function conversationRows(sessions: readonly ConversationSession[] | undefined): ConversationRow[] {
  const rows: ConversationRow[] = [];
  for (const s of sessions ?? []) {
    const kind = scoutOriginKind(s);
    if (!kind || s.deleted_at) continue;
    rows.push({ id: s.id, title: s.title?.trim() || "Untitled thread", project: s.project ?? "", kind, kindLabel: KIND_LABELS[kind], status: conversationStatus(s), updated: s.updated ?? 0 });
  }
  return rows.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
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
