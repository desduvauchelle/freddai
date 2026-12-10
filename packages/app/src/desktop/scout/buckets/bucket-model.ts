/** Pure edits for the Rules page. No React, no clock, no host calls; every function returns a new bucket. */
import type { ArchivedExample, Bucket, BucketStep } from "../types";

export type ExampleKind = "positive" | "negative";

/**
 * Accepts a suggested bucket: clears `suggested`, marks the suggestion approved and enables the bucket.
 * The Training/Automatic state lives in the host, not in the bucket: after saving this result the caller MUST call
 * `auto.activate(bucket.id, "training")` (auto-api `scout_auto_activate`) to start Training.
 */
export function approveSuggestion(b: Bucket): Bucket {
  return { ...b, suggested: false, enabled: true, suggestion: b.suggestion ? { ...b.suggestion, status: "approved" } : undefined };
}

/** Rejects a suggestion: stays out of the bucket list (suggested false), status dismissed, bucket disabled. Caller may delete the bucket instead. */
export function dismissSuggestion(b: Bucket): Bucket {
  return { ...b, suggested: false, enabled: false, suggestion: b.suggestion ? { ...b.suggestion, status: "dismissed" } : undefined };
}

/** Marks `ids` as positive or negative examples, or removes them from both lists (null). An id is never in both. */
export function setExample(b: Bucket, ids: string[], kind: ExampleKind | null): Bucket {
  const drop = new Set(ids);
  const keep = (list: string[]) => list.filter(id => !drop.has(id));
  const pos = keep(b.examples?.positive ?? []);
  const neg = keep(b.examples?.negative ?? []);
  const add = (list: string[]) => [...list, ...ids.filter((id, i) => ids.indexOf(id) === i)];
  return { ...b, examples: { ...b.examples, positive: kind === "positive" ? add(pos) : pos, negative: kind === "negative" ? add(neg) : neg } };
}

/** Adds archived-mail snapshots as positive examples, deduped by messageId (an existing snapshot is kept as is). */
export function addArchivedExamples(b: Bucket, rows: ArchivedExample[]): Bucket {
  const have = new Set((b.examples?.archived ?? []).map(a => a.messageId));
  const add = rows.filter((r, i) => !have.has(r.messageId) && rows.findIndex(x => x.messageId === r.messageId) === i);
  if (!add.length) return b;
  return { ...b, examples: { positive: b.examples?.positive ?? [], negative: b.examples?.negative ?? [], ...b.examples, archived: [...(b.examples?.archived ?? []), ...add] } };
}
export function removeArchivedExample(b: Bucket, messageId: string): Bucket {
  const list = b.examples?.archived;
  if (!list?.some(a => a.messageId === messageId)) return b;
  return { ...b, examples: { positive: b.examples!.positive, negative: b.examples!.negative, ...b.examples, archived: list.filter(a => a.messageId !== messageId) } };
}

/** Which list an item is in, or null. */
export const exampleOf = (b: Bucket, id: string): ExampleKind | null => b.examples?.positive.includes(id) ? "positive" : b.examples?.negative.includes(id) ? "negative" : null;

/** Moves the step at `from` to `to`. Out-of-range indexes throw: a silent no-op would hide a UI bug. */
export function reorderSteps(b: Bucket, from: number, to: number): Bucket {
  const n = b.steps.length;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= n || to >= n) throw new Error(`reorderSteps: ${from} -> ${to} is outside 0..${n - 1}`);
  const steps = [...b.steps];
  const [moved] = steps.splice(from, 1);
  steps.splice(to, 0, moved);
  return { ...b, steps };
}

/** Enabled unless `enabled === false`. */
export const isStepEnabled = (s: BucketStep): boolean => s.enabled !== false;

/** Flips the step's enabled flag; `enabled` forces a value. Throws when the step id is not in the bucket. */
export function toggleStep(b: Bucket, stepId: string, enabled?: boolean): Bucket {
  if (!b.steps.some(s => s.id === stepId)) throw new Error(`toggleStep: step ${stepId} is not in bucket ${b.id}`);
  return { ...b, steps: b.steps.map(s => (s.id === stepId ? { ...s, enabled: enabled ?? !isStepEnabled(s) } : s)) };
}

export function addSource(b: Bucket, sourceId: string): Bucket {
  return b.sourceIds.includes(sourceId) ? b : { ...b, sourceIds: [...b.sourceIds, sourceId] };
}
export function removeSource(b: Bucket, sourceId: string): Bucket {
  return b.sourceIds.includes(sourceId) ? { ...b, sourceIds: b.sourceIds.filter(s => s !== sourceId) } : b;
}
