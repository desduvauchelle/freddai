/** Pure selectors over ScoutState. No React, no IO, no clock: every time-dependent function takes `now` or reads state. */
import type { Bucket, BucketStep, CallKind, Condition, InflowCheck, Item, Message, Run, ScoutState, Source } from "./types";
import { fromActiveSource, isUnprocessed } from "./overview/overview-model";

const MIN = 60_000;
const DAY = 86_400_000;
const inWindow = (item: Item, since: number) => item.receivedAt >= since;

// ---------- Formatting ----------

export function fmtTime(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
/** "2 h 40 m", "2 h", "45 m". */
export function fmtDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} m`;
  return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} m`;
}
const startOfDay = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function relTime(ms: number, now: number): string {
  const diff = now - ms;
  if (diff < 0) return `${MONTHS[new Date(ms).getMonth()]} ${new Date(ms).getDate()}`;
  if (diff < 45_000) return "just now";
  if (diff < 60 * MIN) return `${Math.max(1, Math.round(diff / MIN))} min ago`;
  if (diff < 24 * 60 * MIN && startOfDay(ms) === startOfDay(now)) return `${Math.floor(diff / (60 * MIN))} h ago`;
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / DAY);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} d ago`;
  return `${MONTHS[new Date(ms).getMonth()]} ${new Date(ms).getDate()}`;
}

// ---------- Inflow window ----------

/** The inflow check currently shown: the unfinished one, else the latest. */
export function currentCheck(state: ScoutState): InflowCheck | undefined {
  const c = state.checks.checks;
  return [...c].reverse().find(x => !x.finishedAt) ?? c[c.length - 1];
}
export const currentSince = (state: ScoutState): number => currentCheck(state)?.since ?? 0;
const windowItems = (state: ScoutState, since: number) => state.items.items.filter(i => inWindow(i, since));
const distinct = <T,>(xs: T[]) => new Set(xs).size;

export interface PipelineCounts { in: number; sorted: number; handled: number; waiting: number; toCheck: number; workspaces: number; buckets: number; sources: number }
export function pipelineCounts(state: ScoutState, since: number): PipelineCounts {
  const items = windowItems(state, since).filter(i => fromActiveSource(state, i));
  const handled = items.filter(i => i.status === "handled");
  return {
    in: items.length, sorted: items.length, handled: handled.length,
    waiting: items.filter(i => i.status === "waiting").length, toCheck: items.filter(isUnprocessed).length,
    workspaces: distinct(items.map(i => i.workspaceId)),
    buckets: distinct(handled.map(i => i.ownerBucketId).filter(Boolean)), sources: distinct(items.map(i => i.sourceId)),
  };
}

// ---------- Buckets: ownership and matching ----------

export type Ctx = { items: { sources: Source[] } };
const lc = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'");
const messagesOf = (item: Item): Message[] => (item.data.kind === "email" ? item.data.thread : item.data.kind === "slack" ? item.data.replies : []);
function bodyText(item: Item): string {
  const d = item.data;
  const parts = [item.title, item.preview ?? "", ...messagesOf(item).map(m => m.body)];
  if (d.kind === "slack") parts.push(d.text);
  else if (d.kind === "code") parts.push(d.report ?? "");
  else if (d.kind === "event") parts.push(d.description ?? "");
  else if (d.kind === "meeting") parts.push(d.summary ?? "");
  else if (d.kind === "note") parts.push(d.body);
  else if (d.kind === "notification") parts.push(d.body ?? "");
  else if (d.kind === "todo") parts.push(d.description ?? "");
  return lc(parts.join("\n"));
}
const attachmentsOf = (item: Item): string[] => [...messagesOf(item).flatMap(m => m.attachments ?? []), ...(item.draft?.attachments ?? [])].map(a => lc(a.name));
const FIELD_LABEL: Record<Condition["field"], string> = { from: "from", to: "to", sender: "sender", subject_body: "subject or body", source: "source", attachment: "attachment" };
const OP_LABEL: Record<Condition["op"], string> = { is: "is", is_not: "is not", is_in: "is in", mentions: "mentions", doesnt_mention: "doesn't mention", contains: "contains", doesnt_contain: "doesn't contain" };

function fieldValues(field: Condition["field"], item: Item, ctx: Ctx): string[] {
  const src = ctx.items.sources.find(s => s.id === item.sourceId);
  switch (field) {
    case "from": return [item.from?.email, item.from?.name].filter((x): x is string => !!x).map(lc);
    case "sender": return [item.from?.email, item.from?.name, item.from?.company, item.from ? `${item.from.name} <${item.from.email ?? ""}>` : undefined].filter((x): x is string => !!x).map(lc);
    case "to": return [src?.account, item.data.kind === "email" ? item.data.account : undefined, ...(item.data.kind === "email" ? item.data.thread[0]?.to ?? [] : [])].filter((x): x is string => !!x).map(lc);
    case "subject_body": return [bodyText(item)];
    case "source": return [item.sourceId, src?.label, src?.nickname?.trim(), src?.account].filter((x): x is string => !!x).map(lc);
    case "attachment": return attachmentsOf(item);
  }
}
const describe = (c: Condition) => `${FIELD_LABEL[c.field]} ${OP_LABEL[c.op]} ${c.value}`;
function evalCondition(c: Condition, item: Item, ctx: Ctx): boolean {
  const vals = fieldValues(c.field, item, ctx);
  const v = lc(c.value).trim();
  const list = v.split(",").map(x => x.trim()).filter(Boolean);
  if (c.field === "attachment" && (c.op === "is" || c.op === "is_not")) {
    const has = vals.length > 0;
    const want = !["no", "none", "false"].includes(v);
    return (c.op === "is") === (has === want);
  }
  const is = vals.some(x => x === v);
  const isIn = vals.some(x => list.some(l => x === l || x.endsWith(l)));
  const contains = vals.some(x => x.includes(v));
  const mentions = vals.some(x => list.some(l => x.includes(l)));
  switch (c.op) {
    case "is": return is; case "is_not": return !is; case "is_in": return isIn;
    case "contains": return contains; case "doesnt_contain": return !contains;
    case "mentions": return mentions; case "doesnt_mention": return !mentions;
  }
}
function triggerFits(b: Bucket, item: Item): boolean {
  switch (b.trigger) {
    case "any": return true;
    case "call_ends": return item.type === "meeting";
    case "invite_arrives": return item.type === "event" || (item.type === "email" && /invite/i.test(item.title));
    case "new_message": return item.type !== "event" && item.type !== "meeting";
  }
}
const stepText = (s: BucketStep, item: Item, b: Bucket): string => {
  if (s.kind === "draft_reply") return `${s.label} for ${item.from?.name ?? "the sender"}${b.stopIf.length || b.followThrough ? " · waits for your OK" : ""}`;
  if (s.kind === "file_ticket") return `${s.label}${s.tool ? ` in ${s.tool}` : ""}`;
  return s.label;
};
const REPLY_KINDS = new Set(["draft_reply", "send", "forward"]);

/**
 * A bucket nobody has filled in: no description, examples, conditions, skill check or WHEN/DO text. With nothing to match on it would read as a
 * catch-all (the triage agent routed every unsorted email to a bare "+ New bucket"), so it must never own or catch an item.
 */
export function isUntouchedBucket(b: Bucket): boolean {
  return !b.description?.trim() && !b.whenText?.trim() && !b.doText?.trim() && !b.skillCheck && b.conditions.rules.length === 0
    && !b.examples?.positive?.length && !b.examples?.negative?.length && !b.examples?.archived?.length && !b.suggestion;
}

/**
 * THE source-scope rule: a bucket's rules apply ONLY to mail from an inbox listed in its `sourceIds`. One predicate for ownership
 * (`matchBucket`, `ownerFor`, `alsoFits`), the reducer guards, every bucket picker and the host-guard twin. A bucket belongs to exactly ONE inbox: one with no
 * `sourceIds`, or (stale data) with several, covers nothing, and mail with no account id is covered by no bucket. Rust twin: `bucket_covers_source` in crates/core/src/scout_match.rs.
 */
export const bucketCoversSource = (bucket: Pick<Bucket, "sourceIds">, sourceId: string | undefined): boolean => !!sourceId && bucket.sourceIds?.length === 1 && bucket.sourceIds[0] === sourceId;
/** The one inbox a bucket belongs to (`sourceIds[0]`), or undefined for a bucket with no inbox yet. */
export const bucketInboxId = (bucket: Pick<Bucket, "sourceIds">): string | undefined => bucket.sourceIds?.[0];
/**
 * Defence in depth for the one-inbox rule: may `item` be SHOWN inside / counted for `bucket`? True only when the item's account is the bucket's single inbox.
 * A bucket with no inbox yet (a suggestion or draft not accepted) has nothing to contradict, so it does not filter. Never use this to decide ownership: that is `bucketCoversSource`.
 */
export const itemBelongsToBucketInbox = (bucket: Pick<Bucket, "sourceIds">, item: Pick<Item, "sourceId">): boolean => { const id = bucketInboxId(bucket); return id === undefined || item.sourceId === id; };
/**
 * The ONE inbox accepting a suggested bucket puts it in: the suggestion's own account, else the selected account tab (not "all"), else the account with the
 * most matched emails (the "All" tab), else the first active Gmail source. `undefined` when there is no source at all. Shared by the reducer and the suggestion row.
 */
export function suggestionTargetSourceId(s: Pick<ScoutState, "items">, bucket: Bucket, tab?: string): string | undefined {
  const matched = s.items.items.filter(i => (bucket.suggestion?.matchedItemIds ?? []).includes(i.id));
  const selected = tab && tab !== "all" && s.items.sources.some(x => x.id === tab) ? tab : undefined;
  return bucket.sourceIds[0] ?? selected ?? dominantSourceId(matched) ?? defaultBucketSourceIds(s.items.sources, tab)[0];
}
/** Does a host proposal belong in `bucket`'s views? Its own `source_id` decides when the host sent one, else its item's account; no information at all is kept. */
export const proposalBelongsToBucketInbox = (bucket: Pick<Bucket, "sourceIds">, p: { source_id?: string }, item?: Pick<Item, "sourceId">): boolean =>
  p.source_id ? itemBelongsToBucketInbox(bucket, { sourceId: p.source_id }) : !item || itemBelongsToBucketInbox(bucket, item);
/** True when writing `bucket` would put an ENABLED, non-suggested bucket on no inbox (the host rejects that). */
export const enabledWithoutInbox = (b: Pick<Bucket, "enabled" | "suggested" | "sourceIds">): boolean => b.enabled && !b.suggested && !b.sourceIds?.length;
/** The error text for a bucket write that names more than one inbox (same wording as the host), or undefined when fine. */
export const multiInboxError = (sourceIds: readonly string[] | undefined): string | undefined => (sourceIds && sourceIds.length > 1 ? `a bucket belongs to exactly one inbox (got ${sourceIds.length})` : undefined);
/** The account with the most of `items` (ties: first seen). `undefined` for no items. */
export function dominantSourceId(items: readonly Pick<Item, "sourceId">[]): string | undefined {
  const counts = new Map<string, number>();
  for (const i of items) if (i.sourceId) counts.set(i.sourceId, (counts.get(i.sourceId) ?? 0) + 1);
  let best: string | undefined, n = 0;
  for (const [id, c] of counts) if (c > n) { best = id; n = c; }
  return best;
}
/** True for a bucket with no inbox chosen: it owns nothing and cannot run. */
export const isUnboundBucket = (bucket: Pick<Bucket, "sourceIds">): boolean => !bucket.sourceIds?.length;
/** The buckets of one mail account: those listing `sourceId`. `undefined` or "all" = every bucket. */
export const bucketsForSource = (buckets: Bucket[], sourceId: string | undefined): Bucket[] => (!sourceId || sourceId === "all" ? buckets : buckets.filter(b => bucketCoversSource(b, sourceId)));
/** The buckets an email (or a whole selection) may be assigned to: only those covering EVERY item's account. An item without an account is covered by no bucket, and a named warning says so. */
export function bucketsAssignableTo<B extends Pick<Bucket, "sourceIds">>(items: Pick<Item, "id" | "sourceId"> | readonly Pick<Item, "id" | "sourceId">[], buckets: readonly B[]): B[] {
  const list = Array.isArray(items) ? items as readonly Pick<Item, "id" | "sourceId">[] : [items as Pick<Item, "id" | "sourceId">];
  const missing = list.filter(i => !i.sourceId);
  if (missing.length) console.warn("scout.bucket_assign.no_account", { itemIds: missing.map(i => i.id), note: "item has no account; no bucket covers it" });
  return buckets.filter(b => list.every(i => bucketCoversSource(b, i.sourceId)));
}
/** `sourceIds` for a new bucket: the selected account, else the first active Gmail source, else [] (no source at all; the editor warns, saving is not blocked). */
export function defaultBucketSourceIds(sources: Source[], selectedId?: string): string[] {
  const active = sources.filter(s => !s.removed && !s.paused);
  if (selectedId && selectedId !== "all" && sources.some(s => s.id === selectedId)) return [selectedId];
  const first = active.find(s => s.kind === "gmail");
  return first ? [first.id] : [];
}

export interface BucketMatch { matches: boolean; reasons: string[]; stepsPreview: { step: BucketStep; text: string; skipped?: boolean }[]; alsoFits: Bucket[] }
/** Would `bucket` catch `item`? The skill double-check is assumed true here (no LLM call). */
export function matchBucket(bucket: Bucket, item: Item, state: Ctx & Partial<Pick<ScoutState, "buckets">>): BucketMatch {
  const reasons: string[] = [];
  let ok = true;
  if (isUntouchedBucket(bucket)) { ok = false; reasons.push("bucket is empty: add a description, conditions or examples first"); }
  if (!triggerFits(bucket, item)) { ok = false; reasons.push(`trigger ${bucket.trigger.replace("_", " ")} does not fit a ${item.type}`); }
  if (!bucketCoversSource(bucket, item.sourceId)) { ok = false; reasons.push("source is not watched by this bucket"); }
  const rules = bucket.conditions.rules;
  // No conditions = no local match: routing for such buckets (description/examples only) is left to the triage agent.
  if (!rules.length) { ok = false; if (!isUntouchedBucket(bucket)) reasons.push("no conditions: the triage agent routes by description and examples"); }
  else {
    const results = rules.map(r => ({ r, pass: evalCondition(r, item, state) }));
    const pass = bucket.conditions.match === "all" ? results.every(x => x.pass) : results.some(x => x.pass);
    if (!pass) ok = false;
    if (pass) reasons.push(...results.filter(x => x.pass).map(x => describe(x.r)));
    else reasons.push(...results.filter(x => !x.pass).map(x => `not met: ${describe(x.r)}`));
  }
  if (ok && bucket.skillCheck) reasons.push(`skill: ${bucket.skillCheck.question}`);
  const alsoFits = ok ? (state.buckets?.buckets ?? []).filter(o => o.id !== bucket.id && o.enabled && !o.suggested && matchBucket({ ...o, skillCheck: undefined }, item, { items: state.items }).matches) : [];
  const stepsPreview = ok ? bucket.steps.map(step => ({ step, text: stepText(step, item, bucket), skipped: REPLY_KINDS.has(step.kind) && !["email", "email_draft", "slack"].includes(item.type) ? true : undefined })) : [];
  return { matches: ok, reasons, stepsPreview, alsoFits };
}
/** True when the user took this email out of `bucket` (its id is in `examples.negative`). Twin of Rust `user_excluded`; durable: no rule, classifier or hint may put it back. */
export const userExcluded = (bucket: Pick<Bucket, "examples">, itemId: string): boolean => !!bucket.examples?.negative?.includes(itemId);
/** Sort key of a bucket: a missing or non-finite `priority` counts as 0, like Rust `unwrap_or(0.0)`, so ties break identically (file order). */
export const priorityOf = (b: Pick<Bucket, "priority">): number => (Number.isFinite(b.priority) ? b.priority : 0);
/** First enabled, accepted bucket (by priority, then file order) that matches the item. Buckets that do not cover the item's inbox never own it. */
export function ownerFor(item: Item, buckets: Bucket[], sources: Source[] = []): Bucket | undefined {
  return [...buckets].filter(b => b.enabled && !b.suggested && !userExcluded(b, item.id)).sort((a, b) => priorityOf(a) - priorityOf(b)).find(b => matchBucket(b, item, { items: { sources } }).matches);
}

// ---------- Inflow check ----------

export interface ToCheckGroup { bucket: Bucket; items: Item[]; lead: Item; more: Item[]; groupAction: string }
const callLabel = (kind: CallKind | undefined, n: number) => kind === "review_fix" ? `Review all ${n}` : kind === "approve_decline" ? `Decline all ${n}` : `Approve all ${n}`;
const placeholderBucket = (): Bucket => ({ id: "none", name: "No bucket", code: "--", workspaceId: null, enabled: false, priority: 9999, trigger: "any", sourceIds: [], conditions: { match: "all", rules: [] }, steps: [], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0 });
const rank = (b: Bucket) => (/client request/i.test(b.name) ? -2000 : /\bbug/i.test(b.name) ? -1000 : b.priority);

export function toCheckGroups(state: ScoutState): ToCheckGroup[] {
  const byBucket = new Map<string, { bucket: Bucket; items: Item[] }>();
  for (const it of state.items.items.filter(i => i.status === "to_check")) {
    const bucket = state.buckets.buckets.find(b => b.id === it.ownerBucketId) ?? ownerFor(it, state.buckets.buckets, state.items.sources) ?? placeholderBucket();
    const g = byBucket.get(bucket.id) ?? { bucket, items: [] };
    g.items.push(it);
    byBucket.set(bucket.id, g);
  }
  return [...byBucket.values()].sort((a, b) => rank(a.bucket) - rank(b.bucket)).map(({ bucket, items }) => {
    const sorted = [...items].sort((a, b) => b.receivedAt - a.receivedAt);
    return { bucket, items: sorted, lead: sorted[0], more: sorted.slice(1), groupAction: callLabel(sorted[0].myCall?.kind, sorted.length) };
  });
}

const OUTCOME_TAGS: [RegExp, string][] = [
  [/^archived/i, "archived"], [/^unsubscribed/i, "unsubscribed"], [/^(replied|answered)/i, "answered"], [/^(lc-\d+|ticket)/i, "tickets filed"],
  [/^declined/i, "declined"], [/^muted/i, "muted"], [/^filed/i, "filed"], [/^accepted/i, "accepted"], [/^added to tasks/i, "tasks"], [/^follow-up sent/i, "meetings"],
];
/** "38 archived · 3 unsubscribed" from run outcomes ("Archived", "Replied with … · LC-409"), in first-seen order. */
export function countsText(items: Item[]): string {
  const counts = new Map<string, number>();
  const add = (k: string, n: number) => counts.set(k, (counts.get(k) ?? 0) + n);
  for (const it of items) {
    for (const part of (it.run?.outcome ?? "").split(" · ").map(p => p.trim()).filter(Boolean)) {
      const num = /^(\d+) (task)s?$/i.exec(part);
      if (num) { add("tasks", Number(num[1])); continue; }
      const tag = OUTCOME_TAGS.find(([re]) => re.test(part));
      if (tag) add(tag[1], 1);
    }
  }
  return [...counts].map(([k, n]) => `${n} ${k}`).join(" · ");
}
export interface HandledGroup { bucket: Bucket; items: Item[]; countsText: string }
export function handledGroups(state: ScoutState): HandledGroup[] {
  const since = currentSince(state);
  const groups = new Map<string, Item[]>();
  for (const it of windowItems(state, since).filter(i => i.status === "handled" && i.ownerBucketId)) groups.set(it.ownerBucketId!, [...(groups.get(it.ownerBucketId!) ?? []), it]);
  return [...groups].flatMap(([id, items]) => { const bucket = state.buckets.buckets.find(b => b.id === id); return bucket ? [{ bucket, items, countsText: countsText(items) }] : []; })
    .sort((a, b) => b.items.length - a.items.length);
}
export function waitingItems(state: ScoutState): Item[] {
  return state.items.items.filter(i => i.status === "waiting").sort((a, b) => (a.waiting?.nudgeAt ?? Infinity) - (b.waiting?.nudgeAt ?? Infinity));
}
export function sourceChips(state: ScoutState): { source: Source; count: number }[] {
  const items = windowItems(state, currentSince(state));
  return state.items.sources.map(source => ({ source, count: items.filter(i => i.sourceId === source.id).length }));
}

// ---------- Bucket pages ----------

export interface BucketStats {
  handledThisWeek: number; vsLastWeek: number; waitingForCheck: number;
  sentAsDrafted: { asDrafted: number; total: number; text: string }; timeSavedMinutes: number; timeSavedText: string;
}
const CLOSED = new Set(["handled", "done"]);
/** Weeks end at `state.items.generated`. A bucket that drafts saves about 4.15 min per item, others 1. */
export function bucketStats(bucket: Bucket, state: ScoutState): BucketStats {
  const now = state.items.generated;
  const mine = state.items.items.filter(i => i.ownerBucketId === bucket.id);
  const closed = mine.filter(i => CLOSED.has(i.status) && i.run?.status === "done");
  const week = closed.filter(i => i.receivedAt > now - 7 * DAY && i.receivedAt <= now);
  const prev = closed.filter(i => i.receivedAt > now - 14 * DAY && i.receivedAt <= now - 7 * DAY);
  const drafted = week.filter(i => i.draft && i.draft.status === "sent");
  const asDrafted = drafted.filter(i => !i.draft?.editedByYou).length;
  const minutes = Math.round(week.length * (bucket.steps.some(s => s.kind === "draft_reply") ? 4.15 : 1));
  return { handledThisWeek: week.length, vsLastWeek: week.length - prev.length, waitingForCheck: mine.filter(i => i.status === "to_check").length,
    sentAsDrafted: { asDrafted, total: drafted.length, text: `${asDrafted} of ${drafted.length}` }, timeSavedMinutes: minutes, timeSavedText: fmtDuration(minutes) };
}
export interface RecentRun { item: Item; run: Run; status: "Done" | "Handed off" | "Skipped" | "Running" | "Paused"; outcome?: string }
const RUN_LABEL: Record<Run["status"], RecentRun["status"]> = { done: "Done", handed_off: "Handed off", skipped: "Skipped", running: "Running", paused: "Paused" };
export function recentRuns(bucket: Bucket, state: ScoutState, limit = 6): RecentRun[] {
  return state.items.items.filter(i => i.run && i.run.bucketId === bucket.id).sort((a, b) => b.run!.startedAt - a.run!.startedAt).slice(0, limit)
    .map(item => ({ item, run: item.run!, status: RUN_LABEL[item.run!.status], outcome: item.run!.outcome }));
}
