/** Pure helpers for the Rules page. No React, no clock. */
import type { Bucket, BucketStep, Item, ScoutState, Source, StepKind } from "../types";
import { newStep, STEP_DEFS } from "../buckets/editor-model";
import { reorderSteps } from "../buckets/bucket-model";
import { sourceDisplayName } from "../source-display";
import { priorityOf } from "../model";

export const isPendingSuggestion = (b: Bucket): boolean => !!b.suggested && b.suggestion?.status === "pending";
/** Buckets Freddai proposed that still wait for an answer. */
export const pendingSuggestions = (s: ScoutState): Bucket[] => s.buckets.buckets.filter(isPendingSuggestion);
/** Real buckets: not suggested, not a dismissed suggestion. */
export const liveBuckets = (s: ScoutState): Bucket[] => s.buckets.buckets.filter(b => !b.suggested && b.suggestion?.status !== "dismissed");

export interface BucketGroup { key: string; label: string; buckets: Bucket[]; /** True for the "No inbox chosen" group: its buckets match no mail and cannot run. */ unbound?: boolean }
/** Key and label of the group for buckets that watch more than one inbox. */
export const SEVERAL_INBOXES = { key: "__several", label: "Several inboxes" } as const;
/** Key and label of the group for buckets with no inbox: they own no mail (strict source scope), so they never read as working buckets. */
export const NO_INBOX = { key: "__unbound", label: "No inbox chosen" } as const;
/** Groups by source account (Gmail account, Slack workspace). A bucket with one source sits under it, a bucket with several under "Several inboxes" (it is listed once, never once per source), no sources under "No inbox chosen" (last, flagged `unbound`). Sorted by priority inside a group. */
export function groupBySource(s: ScoutState, buckets: Bucket[]): BucketGroup[] {
  const groups = new Map<string, BucketGroup>();
  const sources = s.items.sources;
  for (const b of [...buckets].sort((x, y) => priorityOf(x) - priorityOf(y))) {
    const first = b.sourceIds[0];
    const several = b.sourceIds.length > 1;
    const src = first ? sources.find(x => x.id === first) : undefined;
    const key = several ? SEVERAL_INBOXES.key : first ?? NO_INBOX.key;
    const label = several ? SEVERAL_INBOXES.label : !first ? NO_INBOX.label : src ? sourceDisplayName(src) : "Unknown source";
    const g = groups.get(key) ?? { key, label, buckets: [], ...(first ? {} : { unbound: true }) };
    g.buckets.push(b);
    groups.set(key, g);
  }
  const order = new Map(sources.map((x, i) => [x.id, i]));
  const rank = (k: string) => (k === NO_INBOX.key ? 2e6 : k === SEVERAL_INBOXES.key ? 1e6 - 1 : order.get(k) ?? 1e6);
  return [...groups.values()].sort((a, b) => rank(a.key) - rank(b.key));
}

/** Sources the bucket does not watch yet. */
/** Sources a bucket can still add: only active ones (not Off, not removed). */
export const availableSources = (b: Bucket, sources: Source[]): Source[] => sources.filter(s => !b.sourceIds.includes(s.id) && !s.paused && !s.removed);

/** Recent inbox items from the bucket's sources, newest first. A bucket with no inbox has none (it matches no mail). */
export function recentItemsFor(s: ScoutState, b: Bucket, limit = 50): Item[] {
  const ids = new Set(b.sourceIds);
  return s.items.items.filter(i => ids.has(i.sourceId)).sort((x, y) => y.receivedAt - x.receivedAt).slice(0, limit);
}

const EXTRA_STEPS: Partial<Record<StepKind, { label: string; tool?: string }>> = { read_thread: { label: "Read thread" }, match_issue: { label: "Match issue" }, use_skill: { label: "Use a skill", tool: "Skill" } };
export function stepLabelFor(kind: StepKind): string { return STEP_DEFS.find(d => d.kind === kind)?.label ?? EXTRA_STEPS[kind]?.label ?? kind; }
/** A fresh step of `kind` with the right label and tool. */
export function makeStep(kind: StepKind): BucketStep {
  const base = newStep(kind);
  const extra = EXTRA_STEPS[kind];
  return extra ? { ...base, label: extra.label, tool: extra.tool } : base;
}

/** dnd-kit drag end -> reordered bucket; undefined when nothing moved. Throws on unknown ids (a UI bug must be loud). */
export function reorderByIds(b: Bucket, activeId: string, overId: string | null | undefined): Bucket | undefined {
  if (!overId || activeId === overId) return undefined;
  const from = b.steps.findIndex(x => x.id === activeId);
  const to = b.steps.findIndex(x => x.id === overId);
  if (from < 0 || to < 0) throw new Error(`reorderByIds: step ${from < 0 ? activeId : overId} is not in bucket ${b.id}`);
  return reorderSteps(b, from, to);
}
export const removeStep = (b: Bucket, stepId: string): Bucket => ({ ...b, steps: b.steps.filter(s => s.id !== stepId) });
export const patchStep = (b: Bucket, stepId: string, patch: Partial<BucketStep>): Bucket => ({ ...b, steps: b.steps.map(s => (s.id === stepId ? { ...s, ...patch } : s)) });

/**
 * Delete flow: the host first (when reachable), and only if it succeeds the local delete + file save.
 * Resolves to an error message (nothing deleted locally when the host failed) or undefined.
 */
export async function deleteBucketFlow(id: string, host: ((bucketId: string) => Promise<unknown>) | undefined, persist: () => Promise<string | undefined>): Promise<string | undefined> {
  if (host) {
    try { await host(id); } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("scout-rules.delete_host_failed", { bucketId: id, message });
      return `The Scout host could not delete it: ${message}`;
    }
  }
  return persist();
}
