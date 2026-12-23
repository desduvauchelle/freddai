import type { ArchivedExample, Bucket, Decision, InflowCheck, Item, RuleLearned, ScoutSettings, ScoutState, Source, Workspace } from "./types";
import { upsertWorkspaces } from "./assignment";
import { addArchivedExamples, dismissSuggestion, removeArchivedExample, setExample } from "./buckets/bucket-model";
import { bucketFromItems } from "./inflow/inflow-model";
import { bucketCoversSource, defaultBucketSourceIds, enabledWithoutInbox, multiInboxError, pipelineCounts, suggestionTargetSourceId } from "./model";
import { currentCheck, fromActiveSource, isUnprocessed, lastFinishedCheck } from "./overview/overview-model";

const HOUR = 3_600_000;
export type GroupVerb = "approve_all" | "review_all" | "decline_all" | "not_now";

export type ScoutAction =
  | { type: "replace"; state: ScoutState }
  | { type: "decision"; itemId: string; action: Decision; at: number }
  | { type: "group"; bucketId: string; verb: GroupVerb; at: number; /** Narrow the bucket to one workspace group. */ workspaceId?: string }
  | { type: "run_inflow"; at: number }
  | { type: "finish_inflow"; at: number }
  /**
   * Assigns an inbox (source) to a Freddai workspace and/or project, or to none (both undefined). Its items follow the workspace in the same change.
   * `workspaceId` must be a workspace of this state; `projectId` is a Freddai project id (the caller picked it from Freddai's list).
   */
  | { type: "inbox_move"; sourceId: string; workspaceId: string | undefined; projectId?: string }
  /** Adds Freddai's workspaces to the file's workspace list and refreshes their name and colour. Scout-only ids already in the file are kept untouched (items may still point at them). */
  | { type: "workspaces_sync"; workspaces: Workspace[] }
  | { type: "item_patch"; itemId: string; patch: Partial<Item> }
  | { type: "draft_body"; itemId: string; body: string }
  | { type: "follow_through"; itemId: string; on: boolean }
  | { type: "thread"; itemId: string; thread: string }
  | { type: "undo_rule"; ruleId: string }
  /** Creates a bucket from emails picked in the Inflow "No bucket yet" list: they become its positive examples and now belong to it. */
  | { type: "create_bucket_from_items"; itemIds: string[]; at: number; /** Snapshots of archived mail; stored on the bucket only, never as items. */ archived?: ArchivedExample[] }
  /** Inflow "Assign to bucket" for archived mail: snapshots become positive examples (deduped by messageId). No item is created or changed. */
  | { type: "add_archived_to_bucket"; bucketId: string; archived: ArchivedExample[]; at: number }
  | { type: "remove_archived_example"; bucketId: string; messageId: string; at: number }
  /** "Add to bucket" in the item panel: the email becomes a positive example (never a duplicate, never also negative) and now belongs to the bucket. */
  | { type: "add_item_to_bucket"; itemId: string; bucketId: string; at: number }
  /** Inflow "Not this bucket": the email leaves `fromBucketId` (negative example there) and lands in `toBucketId` (positive example) or, with null, in "No bucket yet". The old bucket's call on it is cleared. */
  /** `restore` (used by Undo) replaces the usual teaching: each listed bucket gets the email put back to exactly the example membership it had (`none` = in neither list). */
  | { type: "move_item"; itemId: string; fromBucketId: string; toBucketId: string | null; at: number; restore?: ExampleRestore[] }
  /** `sourceId`: the mail account selected in the inbox; the bucket belongs to it (else the first Gmail source). */
  | { type: "create_bucket"; name: string; workspaceId?: string; sourceId?: string; at: number }
  | { type: "bucket_patch"; id: string; patch: Partial<Bucket>; at: number }
  | { type: "bucket_bulk"; ids: string[]; action: { kind: "on" } | { kind: "off" } | { kind: "move"; workspaceId: string | null }; at: number }
  | { type: "bucket_reorder"; ids: string[] }
  /** A suggestion with no account gets one now: the sources of its matched emails, else `sourceId` (selected account), else the first Gmail source. */
  | { type: "bucket_accept_suggested"; id: string; sourceId?: string; at: number }
  | { type: "bucket_dismiss_suggested"; id: string }
  | { type: "bucket_save"; bucket: Bucket; at: number }
  /** Deletes a bucket. One with a `suggestion` stays as a dismissed suggestion so pattern detection does not re-suggest it. */
  | { type: "bucket_delete"; id: string }
  | { type: "sources_replace"; sources: Source[] }
  /** Detected suggested buckets (suggest/detect.ts). Ids already present are left alone. */
  | { type: "suggestions_add"; buckets: Bucket[] }
  /** Patches the suggestion settings in scout-buckets.json (model, last run). */
  | { type: "suggest_settings"; patch: Partial<ScoutSettings> };

export interface ExampleRestore { bucketId: string; was: "positive" | "negative" | "none" }
const mapBuckets = (s: ScoutState, fn: (b: Bucket) => Bucket): ScoutState => ({ ...s, buckets: { ...s.buckets, buckets: s.buckets.buckets.map(fn) } });

/** Items still awaiting action; handled / done / ignored are history and keep their owner. Mirrors RELEASABLE_STATUSES in crates/core/src/scout_sync.rs. */
const RELEASABLE: ReadonlySet<string> = new Set(["new", "to_check", "needs_review", "waiting", "snoozed"]);
/**
 * An item may only be owned by a bucket that covers its account (`bucketCoversSource`: an unbound bucket, or an item with no account, is never covered). Clears the owner (and what makes it look sorted: alsoFits, classifier,
 * confidence, reasoning) of open items owned by one of `bucketIds` whose bucket no longer covers their `sourceId`. Same state object when nothing changes.
 * The items change, so the store persists them with the next inbox save; the host's sync pass repeats the rule.
 */
export function releaseOutOfScope(s: ScoutState, bucketIds: ReadonlySet<string>): ScoutState {
  const buckets = new Map(s.buckets.buckets.filter(b => bucketIds.has(b.id)).map(b => [b.id, b]));
  let changed = false;
  const items = s.items.items.map(i => {
    const b = i.ownerBucketId ? buckets.get(i.ownerBucketId) : undefined;
    if (!b || !RELEASABLE.has(i.status) || bucketCoversSource(b, i.sourceId)) return i;
    changed = true;
    const { ownerBucketId: _o, alsoFits: _a, classifier: _c, confidence: _f, reasoning: _r, ...rest } = i;
    return rest as Item;
  });
  return changed ? { ...s, items: { ...s.items, items } } : s;
}
/** Applies a bucket edit, then releases items the edited bucket no longer covers. */
const withRelease = (s: ScoutState, id: string): ScoutState => releaseOutOfScope(s, new Set([id]));
const nextPriority = (s: ScoutState) => Math.max(-1, ...s.buckets.buckets.filter(b => !b.suggested && b.suggestion?.status !== "dismissed").map(b => b.priority)) + 1;

const mapItem = (s: ScoutState, id: string, fn: (i: Item) => Item): ScoutState =>
  ({ ...s, items: { ...s.items, items: s.items.items.map(i => (i.id === id ? fn(i) : i)) } });

/** Time saved heuristic: each item a bucket handled on its own saves about 1.4 minutes of reading and replying. */
export const MINUTES_PER_HANDLED = 1.4;
/** Next check is suggested three hours after this one starts. */
export const NEXT_CHECK_MS = 3 * HOUR;

function newCheck(s: ScoutState, at: number): InflowCheck {
  const since = lastFinishedCheck(s.checks.checks)?.finishedAt ?? s.items.lastSyncedAt ?? at - 24 * HOUR;
  const c = pipelineCounts(s, since);
  return {
    id: `chk-${at}`, startedAt: at, since,
    counts: { ...c, workspaces: s.items.workspaces.length, buckets: s.buckets.buckets.filter(b => b.enabled).length, sources: s.items.sources.length },
    decisions: [], rulesLearned: [], timeSavedMinutes: Math.round(c.handled * MINUTES_PER_HANDLED), nextCheckAt: at + NEXT_CHECK_MS,
  };
}

/**
 * Ensures an unfinished check exists. An existing unfinished check keeps its id, window and decisions but its pipeline counts are
 * recomputed from the items on hand: a pull that lands after the check was opened must not leave "0 came in" on the page.
 */
export function ensureCheck(s: ScoutState, at: number): ScoutState {
  const cur = currentCheck(s.checks.checks);
  if (!cur) return { ...s, checks: { ...s.checks, checks: [...s.checks.checks, newCheck(s, at)] } };
  const c = pipelineCounts(s, cur.since);
  const counts = { ...cur.counts, ...c, workspaces: s.items.workspaces.length, buckets: s.buckets.buckets.filter(b => b.enabled).length, sources: s.items.sources.length };
  const same = (Object.keys(counts) as (keyof typeof counts)[]).every(k => counts[k] === cur.counts[k]);
  if (same) return s;
  return { ...s, checks: { ...s.checks, checks: s.checks.checks.map(x => (x.id === cur.id ? { ...x, counts, timeSavedMinutes: Math.round(c.handled * MINUTES_PER_HANDLED) } : x)) } };
}

const withCheck = (s: ScoutState, fn: (c: InflowCheck) => InflowCheck): ScoutState => {
  const cur = currentCheck(s.checks.checks)!;
  return { ...s, checks: { ...s.checks, checks: s.checks.checks.map(c => (c.id === cur.id ? fn(c) : c)) } };
};

const stub = (bucket: Bucket | undefined, item: Item, at: number): RuleLearned => ({
  id: `rl-${item.id}-${at}`, bucketId: bucket?.id ?? item.ownerBucketId ?? "", whenText: bucket?.whenText ?? bucket?.name ?? "Similar items",
  thenText: "Use your edited reply", learnedFrom: item.title, fromItemId: item.id, createdAt: at, undone: false,
});

export function applyDecision(s0: ScoutState, itemId: string, action: Decision, at: number): ScoutState {
  const item = s0.items.items.find(i => i.id === itemId);
  if (!item) return s0;
  // Edit only opens the panel (handled by the shell); nothing is decided yet.
  if (action === "edit") return s0;
  let s = ensureCheck(s0, at);
  const alreadyDecided = currentCheck(s.checks.checks)!.decisions.some(d => d.itemId === itemId);
  let learned: RuleLearned | undefined;
  if (action === "approve" && item.draft?.editedByYou) learned = stub(s.buckets.buckets.find(b => b.id === item.ownerBucketId), item, at);
  s = withCheck(s, c => ({
    ...c, decisions: [...c.decisions.filter(d => d.itemId !== itemId), { itemId, action, at }],
    rulesLearned: learned ? [...c.rulesLearned, learned.id] : c.rulesLearned,
  }));
  if (learned && !alreadyDecided) s = { ...s, buckets: { ...s.buckets, rulesLearned: [...s.buckets.rulesLearned, learned] } };
  const log = (i: Item, label: string): Item => ({ ...i, timeline: [...(i.timeline ?? []), { at, label }] });
  switch (action) {
    case "approve":
      // An approved email is a positive example of its bucket (never also negative); runs for proposal and proposal-less approvals alike.
      if (item.ownerBucketId) s = mapBuckets(s, b => (b.id === item.ownerBucketId ? { ...setExample(b, [itemId], "positive"), updatedAt: at } : b));
      return mapItem(s, itemId, i => log({ ...i, status: i.followThrough ? "needs_review" : "done", draft: i.draft ? { ...i.draft, status: "approved" } : i.draft }, "Approved by you"));
    case "ignore": return mapItem(s, itemId, i => log({ ...i, status: "ignored" }, "Ignored by you"));
    case "not_now": return mapItem(s, itemId, i => log({ ...i, status: "snoozed", snoozedUntil: at + 24 * HOUR }, "Snoozed by you"));
    default: return s;
  }
}

export function reduce(s: ScoutState, a: ScoutAction): ScoutState {
  switch (a.type) {
    case "replace": return a.state;
    case "sources_replace": return { ...s, items: { ...s.items, sources: a.sources } };
    case "suggest_settings": return { ...s, buckets: { ...s.buckets, settings: { ...s.buckets.settings, ...a.patch } } };
    case "suggestions_add": {
      const have = new Set(s.buckets.buckets.map(b => b.id));
      const add = a.buckets.filter(b => !have.has(b.id));
      return add.length ? { ...s, buckets: { ...s.buckets, buckets: [...s.buckets.buckets, ...add] } } : s;
    }
    case "decision": return applyDecision(s, a.itemId, a.action, a.at);
    case "group": {
      const decided = new Set(currentCheck(s.checks.checks)?.decisions.map(d => d.itemId));
      const action: Decision = a.verb === "not_now" ? "not_now" : "approve";
      return s.items.items.filter(i => isUnprocessed(i) && fromActiveSource(s, i) && (i.ownerBucketId ?? "") === a.bucketId && (a.workspaceId === undefined || i.workspaceId === a.workspaceId) && !decided.has(i.id))
        .reduce((acc, i) => applyDecision(acc, i.id, action, a.at), s);
    }
    case "run_inflow": return ensureCheck(s, a.at);
    case "finish_inflow": {
      const s1 = ensureCheck(s, a.at);
      return withCheck(s1, c => ({ ...c, finishedAt: a.at, counts: { ...pipelineCounts(s1, c.since), toCheck: c.counts.toCheck, workspaces: c.counts.workspaces, buckets: c.counts.buckets, sources: c.counts.sources } }));
    }
    case "inbox_move": {
      if (!s.items.sources.some(x => x.id === a.sourceId)) return s;
      if (a.workspaceId !== undefined && !s.items.workspaces.some(w => w.id === a.workspaceId)) return s;
      const sources = s.items.sources.map(x => { if (x.id !== a.sourceId) return x; const { workspaceId: _w, projectId: _p, ...rest } = x; return { ...rest, ...(a.workspaceId ? { workspaceId: a.workspaceId } : {}), ...(a.projectId ? { projectId: a.projectId } : {}) }; });
      // An item is in its inbox's workspace. An inbox with no workspace leaves its items as they are.
      const items = a.workspaceId ? s.items.items.map(i => (i.sourceId === a.sourceId && i.workspaceId !== a.workspaceId ? { ...i, workspaceId: a.workspaceId! } : i)) : s.items.items;
      return { ...s, items: { ...s.items, sources, items } };
    }
    case "workspaces_sync": {
      const next = upsertWorkspaces(s.items.workspaces, a.workspaces);
      return next === s.items.workspaces ? s : { ...s, items: { ...s.items, workspaces: next } };
    }
    case "item_patch": return mapItem(s, a.itemId, i => ({ ...i, ...a.patch }));
    case "draft_body": return mapItem(s, a.itemId, i => (i.draft ? { ...i, draft: { ...i.draft, body: a.body, editedByYou: true } } : i));
    case "follow_through": return mapItem(s, a.itemId, i => ({ ...i, followThrough: a.on }));
    case "thread": return mapItem(s, a.itemId, i => ({ ...i, thread: a.thread }));
    case "undo_rule": return { ...s, buckets: { ...s.buckets, rulesLearned: s.buckets.rulesLearned.map(r => (r.id === a.ruleId ? { ...r, undone: true } : r)) } };
    case "create_bucket_from_items": {
      const ids = new Set(a.itemIds);
      const picked = s.items.items.filter(i => ids.has(i.id));
      if (!picked.length && !a.archived?.length) return s;
      if (new Set(picked.map(i => i.sourceId)).size > 1) { console.error("scout.bucket.create_refused", { reason: "selection spans several inboxes", itemIds: a.itemIds }); return s; }
      const b = bucketFromItems(s, picked, a.at, a.archived);
      return { ...s, buckets: { ...s.buckets, buckets: [...s.buckets.buckets, b] }, items: { ...s.items, items: s.items.items.map(i => (ids.has(i.id) ? { ...i, ownerBucketId: b.id } : i)) } };
    }
    case "add_archived_to_bucket": {
      if (!s.buckets.buckets.some(b => b.id === a.bucketId)) return s;
      return mapBuckets(s, b => (b.id === a.bucketId ? { ...addArchivedExamples(b, a.archived), updatedAt: a.at } : b));
    }
    case "remove_archived_example": return mapBuckets(s, b => (b.id === a.bucketId && b.examples?.archived?.some(x => x.messageId === a.messageId) ? { ...removeArchivedExample(b, a.messageId), updatedAt: a.at } : b));
    case "add_item_to_bucket": {
      const target = s.buckets.buckets.find(b => b.id === a.bucketId);
      const it = s.items.items.find(i => i.id === a.itemId);
      if (!target || !it || !bucketCoversSource(target, it.sourceId)) return s;
      return { ...mapBuckets(s, b => (b.id === a.bucketId ? { ...setExample(b, [a.itemId], "positive"), updatedAt: a.at } : b)), items: { ...s.items, items: s.items.items.map(i => (i.id === a.itemId ? { ...i, ownerBucketId: a.bucketId } : i)) } };
    }
    case "move_item": {
      const item = s.items.items.find(i => i.id === a.itemId);
      const to = a.toBucketId === null ? undefined : s.buckets.buckets.find(b => b.id === a.toBucketId);
      if (!item || (a.toBucketId !== null && !to) || (to && !bucketCoversSource(to, item.sourceId))) return s;
      const restore = a.restore ? new Map(a.restore.map(r => [r.bucketId, r.was] as const)) : undefined;
      const moved = restore ? mapBuckets(s, b => (restore.has(b.id) ? { ...setExample(b, [a.itemId], (restore.get(b.id) === "none" ? null : restore.get(b.id) as "positive" | "negative")), updatedAt: a.at } : b))
        : mapBuckets(s, b => (b.id === a.fromBucketId ? { ...setExample(b, [a.itemId], "negative"), updatedAt: a.at } : b.id === a.toBucketId ? { ...setExample(b, [a.itemId], "positive"), updatedAt: a.at } : b));
      return mapItem(moved, a.itemId, i => ({
        ...i, ownerBucketId: to?.id, myCall: undefined, stoppedFor: undefined, proposalId: undefined,
        timeline: [...(i.timeline ?? []), { at: a.at, label: `Moved by you from ${s.buckets.buckets.find(b => b.id === a.fromBucketId)?.name ?? "its bucket"} to ${to?.name ?? "No bucket"}` }],
      }));
    }
    case "create_bucket": {
      const code = a.name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]!.toUpperCase()).join("") || "NB";
      const b: Bucket = {
        id: `bkt-${a.at}`, name: a.name, code, workspaceId: a.workspaceId ?? null, enabled: defaultBucketSourceIds(s.items.sources, a.sourceId).length > 0, priority: Math.max(0, ...s.buckets.buckets.map(x => x.priority)) + 1,
        trigger: "new_message", sourceIds: defaultBucketSourceIds(s.items.sources, a.sourceId), conditions: { match: "all", rules: [] }, steps: [],
        stopIf: [], followThrough: false, createdAt: a.at, updatedAt: a.at, suggested: false,
      };
      return { ...s, buckets: { ...s.buckets, buckets: [...s.buckets.buckets, b] } };
    }
    case "bucket_patch": {
      const err = multiInboxError(a.patch.sourceIds);
      if (err) { console.error("scout.bucket.write_refused", { action: "bucket_patch", bucketId: a.id, message: err }); return s; }
      const target = s.buckets.buckets.find(b => b.id === a.id);
      if (target && enabledWithoutInbox({ ...target, ...a.patch })) { console.error("scout.bucket.write_refused", { action: "bucket_patch", bucketId: a.id, message: "an enabled bucket belongs to exactly one inbox (got 0)" }); return s; }
      return withRelease(mapBuckets(s, b => (b.id === a.id ? { ...b, ...a.patch, updatedAt: a.at } : b)), a.id);
    }
    case "bucket_bulk": {
      const ids = new Set(a.ids);
      return mapBuckets(s, b => !ids.has(b.id) || (a.action.kind === "on" && !b.sourceIds.length && !b.suggested) ? b : { ...b, updatedAt: a.at, ...(a.action.kind === "move" ? { workspaceId: a.action.workspaceId } : { enabled: a.action.kind === "on" }) });
    }
    case "bucket_reorder": {
      const pos = new Map(a.ids.map((id, i) => [id, i]));
      return mapBuckets(s, b => (pos.has(b.id) ? { ...b, priority: pos.get(b.id)! } : b));
    }
    case "bucket_accept_suggested": {
      const p = nextPriority(s);
      // One inbox: the suggestion's own, else the selected account tab, else (All) the account with the most matched emails. Only that account's mail is attached.
      const target = s.buckets.buckets.find(b => b.id === a.id);
      if (target && !suggestionTargetSourceId(s, target, a.sourceId)) { console.error("scout.bucket.write_refused", { action: "bucket_accept_suggested", bucketId: a.id, message: "no inbox to put the bucket in (an enabled bucket belongs to exactly one inbox)" }); return s; }
      const accept = (b: Bucket): Bucket => {
        const matched = s.items.items.filter(i => (b.suggestion?.matchedItemIds ?? []).includes(i.id));
        const account = suggestionTargetSourceId(s, b, a.sourceId);
        const keep = new Set(matched.filter(i => i.sourceId === account).map(i => i.id));
        const own = (id: string) => !matched.some(i => i.id === id) || keep.has(id);
        return {
          ...b, sourceIds: account ? [account] : [], enabled: true, suggested: false, priority: p, updatedAt: a.at,
          ...(b.suggestion ? { suggestion: { ...b.suggestion, status: "approved" as const, matchedItemIds: b.suggestion.matchedItemIds.filter(own), ...(b.suggestion.matched ? { matched: b.suggestion.matched.filter(m => own(m.id)) } : {}) } } : {}),
          ...(b.examples ? { examples: { ...b.examples, positive: (b.examples.positive ?? []).filter(own), negative: (b.examples.negative ?? []).filter(own) } } : {}),
        };
      };
      return withRelease(mapBuckets(s, b => (b.id === a.id ? accept(b) : b)), a.id);
    }
    // Keep the bucket as a dismissed suggestion so pattern detection (suggest/mine.ts) does not re-suggest it.
    // A legacy suggested bucket without a `suggestion` has no pattern to remember, so it is deleted as before.
    case "bucket_dismiss_suggested": return mapBuckets({ ...s, buckets: { ...s.buckets, buckets: s.buckets.buckets.filter(b => !(b.id === a.id && b.suggested && !b.suggestion)) } }, b => (b.id === a.id && b.suggested ? dismissSuggestion(b) : b));
    case "bucket_delete": {
      const buckets = s.buckets.buckets.flatMap(b => (b.id !== a.id ? [b] : b.suggestion ? [dismissSuggestion(b)] : []));
      return { ...s, buckets: { ...s.buckets, buckets } };
    }
    case "bucket_save": {
      const err = multiInboxError(a.bucket.sourceIds);
      if (err) { console.error("scout.bucket.write_refused", { action: "bucket_save", bucketId: a.bucket.id, message: err }); return s; }
      const exists = s.buckets.buckets.some(b => b.id === a.bucket.id);
      if (!a.bucket.sourceIds.length) { console.error("scout.bucket.write_refused", { action: "bucket_save", bucketId: a.bucket.id, message: "an enabled bucket belongs to exactly one inbox (got 0)" }); return s; }
      const saved: Bucket = { ...a.bucket, enabled: true, suggested: false, updatedAt: a.at, priority: exists ? a.bucket.priority : nextPriority(s) };
      return withRelease({ ...s, buckets: { ...s.buckets, buckets: exists ? s.buckets.buckets.map(b => (b.id === saved.id ? saved : b)) : [...s.buckets.buckets, saved] } }, saved.id);
    }
  }
}
