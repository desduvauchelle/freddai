/** Pure "today" numbers for the Inflow summary header. No React, no IO, no clock: `now` is passed in. */
import type { InflowCheck, Item, ScoutState } from "../types";
import { fromActiveSource } from "../overview/overview-model";
import type { ProposalView } from "../proposals/proposals-model";
import { stepErrors } from "../proposals/proposals-model";
import { hasBucket, openCheckItems } from "./inflow-model";
import { listedSources } from "../sources/sources-model";

/** Local midnight of the day containing `ms`. */
export function startOfToday(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
/** Local midnight that ends the day containing `ms` (DST safe). */
export function nextMidnight(ms: number): number {
  const d = new Date(ms);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

export interface FailureReason { text: string; count: number }
export interface TodayFailures {
  /** Failed proposals decided (or created, when undecided) today. */
  total: number;
  /** Top 3 distinct reasons, most frequent first. */
  reasons: FailureReason[];
  /** Failed proposals whose reason is not in `reasons`. */
  other: number;
  /** Bucket with the most failures today: the run log to open. */
  bucketId?: string;
}
export interface TodaySummary {
  startOfDay: number;
  in: number;
  /** IN items that were routed to a bucket. */
  sorted: number;
  sortedWorkspaces: number;
  sortedInboxes: number;
  handled: number;
  handledBuckets: number;
  /** All items waiting on others right now (not windowed). */
  waiting: number;
  /** All open items (not windowed). */
  toCheck: number;
  toCheckNew: number;
  toCheckOlder: number;
  /** Added sources that are On, and every added source. */
  activeSources: number;
  totalSources: number;
  failures: TodayFailures;
}

const decidedAt = (p: ProposalView): number => p.decided_at ?? p.created_at;
/** When an item was handled: the run's end, else its last timeline entry; undefined when the item carries neither. */
const handledAt = (i: Item): number | undefined => i.run?.endedAt ?? i.timeline?.[i.timeline.length - 1]?.at;

const reasonOf = (p: ProposalView): string => {
  const raw = stepErrors(p)[0] ?? p.held_reason ?? "";
  const line = raw.split("\n").find(l => l.trim())?.trim() ?? "";
  return line ? (line.length > 110 ? `${line.slice(0, 109)}…` : line) : "Failed without an error message";
};

export function todayFailures(proposals: readonly ProposalView[], start: number): TodayFailures {
  // Only an item's LATEST proposal (per bucket) counts, and only while it is still failed/partial: a retry that succeeded, or a newer run, clears it.
  const latest = new Map<string, ProposalView>();
  for (const p of proposals) { const k = `${p.item_id}|${p.bucket_id}`; const c = latest.get(k); if (!c || p.created_at > c.created_at) latest.set(k, p); }
  const failed = [...latest.values()].filter(p => (p.state === "failed" || p.state === "partial") && decidedAt(p) >= start);
  const byReason = new Map<string, number>();
  const byBucket = new Map<string, number>();
  for (const p of failed) {
    const r = reasonOf(p);
    byReason.set(r, (byReason.get(r) ?? 0) + 1);
    byBucket.set(p.bucket_id, (byBucket.get(p.bucket_id) ?? 0) + 1);
  }
  const sorted = [...byReason].map(([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
  const reasons = sorted.slice(0, 3);
  const bucketId = [...byBucket].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { total: failed.length, reasons, other: failed.length - reasons.reduce((n, r) => n + r.count, 0), ...(bucketId ? { bucketId } : {}) };
}

/**
 * The Inflow header numbers for the day that contains `now` (local midnight to now).
 * - IN: distinct items received today from active sources, plus items a bucket executed today that are no longer in the list
 *   (auto-archived / unsubscribed). A proposal carries no received time, so an executed-today proposal whose item is gone counts as "came in today".
 * - SORTED: IN items an existing bucket owns (`ownerBucketId`); gone items count through their proposal's bucket.
 * - HANDLED: distinct items with an executed proposal decided today, plus items from active sources now handled/done today
 *   (timestamp: run end, else last timeline entry, else received time).
 * - WAITING and TO CHECK are current states, never windowed.
 */
export function todaySummary(state: ScoutState, check: InflowCheck, proposals: readonly ProposalView[], now: number): TodaySummary {
  const start = startOfToday(now);
  const items = state.items.items;
  const inboxIds = new Set(items.map(i => i.id));
  const active = items.filter(i => fromActiveSource(state, i));
  const bucketById = new Map(state.buckets.buckets.map(b => [b.id, b]));

  const executedToday = proposals.filter(p => p.state === "executed" && decidedAt(p) >= start);
  const goneProposals = executedToday.filter(p => !inboxIds.has(p.item_id));
  const goneById = new Map(goneProposals.map(p => [p.item_id, p]));

  const arrived = active.filter(i => i.receivedAt >= start);
  const sortedItems = arrived.filter(i => hasBucket(state, i));
  const sortedGone = [...goneById.values()].filter(p => !!p.bucket_id);

  const handledIds = new Set<string>(executedToday.map(p => p.item_id));
  const handledBucketIds = new Set<string>(executedToday.map(p => p.bucket_id).filter(Boolean));
  for (const i of active) {
    if (i.status !== "handled" && i.status !== "done") continue;
    if ((handledAt(i) ?? i.receivedAt) < start) continue;
    handledIds.add(i.id);
    if (i.ownerBucketId) handledBucketIds.add(i.ownerBucketId);
  }

  const open = openCheckItems(state, check);
  const toCheckNew = open.filter(i => i.receivedAt >= start).length;
  const sources = listedSources(state.items.sources);

  return {
    startOfDay: start,
    in: arrived.length + goneById.size,
    sorted: sortedItems.length + sortedGone.length,
    sortedWorkspaces: new Set([...sortedItems.map(i => i.workspaceId), ...sortedGone.map(p => bucketById.get(p.bucket_id)?.workspaceId).filter((w): w is string => !!w)]).size,
    sortedInboxes: new Set(sortedItems.map(i => i.sourceId)).size,
    handled: handledIds.size,
    handledBuckets: handledBucketIds.size,
    waiting: active.filter(i => i.status === "waiting").length,
    toCheck: open.length,
    toCheckNew,
    toCheckOlder: open.length - toCheckNew,
    activeSources: sources.filter(s => !s.paused).length,
    totalSources: sources.length,
    failures: todayFailures(proposals, start),
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export const sourcesCaption = (t: TodaySummary) => `from ${t.activeSources} of ${t.totalSources} sources`;
export const sortedCaption = (t: TodaySummary) => `into ${plural(t.sortedWorkspaces, "workspace", "workspaces")}, ${plural(t.sortedInboxes, "inbox", "inboxes")}`;
export const handledCaption = (t: TodaySummary) => `by ${plural(t.handledBuckets, "bucket", "buckets")}, every step logged`;
export const toCheckCaption = (t: TodaySummary) => `${t.toCheckNew} new today, ${t.toCheckOlder} older`;
