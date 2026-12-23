import { fromActiveSource, isUnprocessed } from "../overview/overview-model";
import { archivedAsItems } from "./archived";
import type { ArchivedExample, Bucket, Condition, Decision, InflowCheck, Item, MyCall, ScoutState, Source, SourceKind, Workspace } from "../types";
import { inboxName, sourceDisplayName } from "../source-display";
import { bucketCoversSource, dominantSourceId, itemBelongsToBucketInbox } from "../model";

const timeFmt = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
export const fmtTime = (ts: number): string => timeFmt.format(new Date(ts));

export function fmtEyebrow(now: number): string {
  const d = new Date(now);
  const day = `${d.toLocaleDateString("en-US", { weekday: "long" })}, ${d.toLocaleDateString("en-US", { month: "short" })} ${d.getDate()}`;
  return `${day} · Today`.toUpperCase();
}

export function fmtDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h > 0 ? `${h} h ${m} m` : `${m} m`;
}

export function fmtAgo(now: number, ts?: number): string {
  if (ts == null) return "never";
  const min = Math.floor((now - ts) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

const KIND_LETTER: Record<SourceKind, string> = { gmail: "G", slack: "S", calendar: "C", meet: "M", zoom: "Z", github: "H", discord: "D", linear: "L", notifications: "N", other: "?" };
export const sourceLetter = (s: Pick<Source, "kind">): string => KIND_LETTER[s.kind];

export const pct = (part: number, total: number): number => (total > 0 ? (part / total) * 100 : 0);

/** Items that came in during this check's window. */
export function windowItems(state: ScoutState, check: InflowCheck): Item[] {
  return state.items.items.filter(i => i.receivedAt >= check.since);
}

/** Scout already dealt with this item: handled or done (status). */
export const isHandledItem = (i: Pick<Item, "status">): boolean => i.status === "handled" || i.status === "done";

/** Finished before anyone looks at it now: decided in this check, handled / done, or ignored. Such rows are not listed when the inbox opens. */
export const isFinishedItem = (check: InflowCheck, i: Pick<Item, "id" | "status">): boolean =>
  check.decisions.some(d => d.itemId === i.id) || isHandledItem(i) || i.status === "ignored";

export interface WorkspaceStat { workspace: Workspace; total: number; handled: number; waiting: number; needYou: number; /** The inboxes (sources) the workspace's items came through. */ inboxes: { id: string; name: string }[] }
export function workspaceStats(state: ScoutState, check: InflowCheck): WorkspaceStat[] {
  const items = windowItems(state, check);
  return [...state.items.workspaces].sort((a, b) => a.order - b.order).map(workspace => {
    const mine = items.filter(i => i.workspaceId === workspace.id);
    const sourceIds = [...new Set(mine.map(i => i.sourceId))];
    return {
      workspace,
      total: mine.length,
      handled: mine.filter(i => i.status === "handled" || i.status === "done").length,
      waiting: mine.filter(i => i.status === "waiting").length,
      needYou: mine.filter(i => i.status === "to_check" || i.status === "needs_review").length,
      inboxes: sourceIds.map(id => { const s = state.items.sources.find(x => x.id === id); return { id, name: s ? inboxName(s) : id }; }),
    };
  }).filter(w => w.total > 0);
}

export type GroupVerb = "approve_all" | "review_all" | "decline_all";
export function groupVerb(call?: MyCall): { verb: GroupVerb; label: string } {
  switch (call?.kind) {
    case "review_fix": return { verb: "review_all", label: "Review all" };
    case "approve_decline": return { verb: "decline_all", label: "Decline all" };
    default: return { verb: "approve_all", label: "Approve all" };
  }
}

const decidedIds = (check: InflowCheck): Set<string> => new Set(check.decisions.map(d => d.itemId));

function bucketRank(b: Bucket | undefined): number {
  const name = b?.name ?? "";
  if (/client/i.test(name)) return 0;
  if (/bug/i.test(name)) return 1;
  return 2;
}

export interface CheckGroup {
  /** bucket × workspace; unique per group. */
  key: string;
  bucketId: string;
  bucket?: Bucket;
  workspaceId: string;
  workspace?: Workspace;
  items: Item[];
  lead: Item;
}

export const checkGroupKey = (i: Pick<Item, "ownerBucketId" | "workspaceId">): string => `${i.ownerBucketId ?? ""}|${i.workspaceId}`;

/** Items still to decide in this check: unprocessed (new / to_check), from an active source, not decided here. */
export const openCheckItems = (state: ScoutState, check: InflowCheck): Item[] => {
  const decided = decidedIds(check);
  return state.items.items.filter(i => isUnprocessed(i) && fromActiveSource(state, i) && !decided.has(i.id));
};

/** Open Inflow items grouped by owner bucket × workspace: client requests first, then bug reports, then bucket priority, then workspace order. */
export function checkGroups(state: ScoutState, check: InflowCheck): CheckGroup[] {
  const byKey = new Map<string, Item[]>();
  for (const item of openCheckItems(state, check)) {
    const key = checkGroupKey({ ...item, ownerBucketId: effectiveOwnerId(state, item) || undefined });
    byKey.set(key, [...(byKey.get(key) ?? []), item]);
  }
  const wsOrder = (g: CheckGroup) => g.workspace?.order ?? 999;
  const groups: CheckGroup[] = [...byKey.entries()].map(([key, items]) => {
    const lead = items[0]!;
    const bucketId = effectiveOwnerId(state, lead);
    return {
      key, bucketId, bucket: state.buckets.buckets.find(b => b.id === bucketId), workspaceId: lead.workspaceId,
      workspace: state.items.workspaces.find(w => w.id === lead.workspaceId), items, lead,
    };
  });
  return groups.sort((a, b) => bucketRank(a.bucket) - bucketRank(b.bucket) || (a.bucket?.priority ?? 999) - (b.bucket?.priority ?? 999)
    || a.bucketId.localeCompare(b.bucketId) || wsOrder(a) - wsOrder(b) || (a.workspace?.name ?? "").localeCompare(b.workspace?.name ?? ""));
}

export const queueOf = (groups: CheckGroup[]): string[] => groups.flatMap(g => g.items.map(i => i.id));

/** Total calls in this check: still open plus already decided here. */
export function checkTotals(state: ScoutState, check: InflowCheck): { total: number; checked: number; left: number } {
  const open = openCheckItems(state, check).length;
  const checked = decidedIds(check).size;
  return { total: open + checked, checked, left: open };
}

export interface HandledBucket { bucketId: string; bucket?: Bucket; items: Item[]; summary: string }
export function groupByBucket(items: Item[]): Map<string, Item[]> {
  const map = new Map<string, Item[]>();
  for (const item of items) {
    const key = item.ownerBucketId ?? "";
    const group = map.get(key);
    if (group) group.push(item);
    else map.set(key, [item]);
  }
  return map;
}

export function handledBuckets(state: ScoutState, check: InflowCheck): HandledBucket[] {
  const map = groupByBucket(windowItems(state, check).filter(i => i.status === "handled"));
  return [...map.entries()].map(([bucketId, items]) => ({
    bucketId,
    bucket: state.buckets.buckets.find(b => b.id === bucketId),
    items: [...items].sort((a, b) => b.receivedAt - a.receivedAt),
    summary: outcomeSummary(items),
  })).sort((a, b) => b.items.length - a.items.length);
}

export function outcomeSummary(items: Item[]): string {
  const counts = new Map<string, number>();
  for (const i of items) {
    const text = (i.run?.outcome ?? "handled").split(" · ")[0]!.trim();
    const key = text.charAt(0).toLowerCase() + text.slice(1);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, n]) => `${n} ${t}`).join(" · ");
}

export const waitingItems = (state: ScoutState, check: InflowCheck): Item[] =>
  windowItems(state, check).filter(i => i.status === "waiting");

export function describeDecision(item: Item, action: Decision): string {
  switch (action) {
    case "approve": return item.myCall ? `${item.myCall.label}: ${item.title}` : `Approved: ${item.title}`;
    case "edit": return `Edited before sending: ${item.title}`;
    case "ignore": return `Ignored: ${item.title}`;
    case "not_now": return `Saved for later: ${item.title}`;
    case "suggest_automation": return `Suggested automation for: ${item.title}`;
  }
}

/** Workspace where 3 or more calls were ignored in this check. */
export function skipSuggestion(state: ScoutState, check: InflowCheck): { workspace: Workspace; count: number } | null {
  const counts = new Map<string, number>();
  for (const d of check.decisions) {
    if (d.action !== "ignore") continue;
    const item = state.items.items.find(i => i.id === d.itemId);
    if (item) counts.set(item.workspaceId, (counts.get(item.workspaceId) ?? 0) + 1);
  }
  for (const [id, count] of counts) {
    const workspace = state.items.workspaces.find(w => w.id === id);
    if (workspace && count >= 3) return { workspace, count };
  }
  return null;
}

export function workspaceShort(name: string): string {
  const words = name.split(/\s+/).filter(Boolean);
  return words.length > 1 ? words.map(w => w[0]!.toUpperCase()).join("") : name;
}

// ---------- No bucket yet ----------

/** True when the item is owned by a bucket that exists in this state. */
/** An owner bucket that does not cover the item's mail account (e.g. the bucket was narrowed after the item was sorted) does not own it: the item shows as "No bucket". */
export const hasBucket = (state: ScoutState, i: Pick<Item, "ownerBucketId"> & { sourceId?: string }): boolean => {
  const b = i.ownerBucketId ? state.buckets.buckets.find(x => x.id === i.ownerBucketId) : undefined;
  return !!b && bucketCoversSource(b, i.sourceId) && itemBelongsToBucketInbox(b, { sourceId: i.sourceId as string });
};

/** The owner bucket id that counts for display and grouping: `""` when the item has none, the bucket is gone or it is out of scope for the item's account. */
export const effectiveOwnerId = (state: ScoutState, i: Pick<Item, "ownerBucketId"> & { sourceId?: string }): string => (hasBucket(state, i) ? i.ownerBucketId! : "");

/** Open Inflow items no bucket owns (never matched, or owned by a bucket that no longer exists), newest first. */
export const noBucketItems = (state: ScoutState, check: InflowCheck): Item[] =>
  openCheckItems(state, check).filter(i => !hasBucket(state, i)).sort((a, b) => b.receivedAt - a.receivedAt);

/** Every email Scout holds that no existing bucket owns (any status, any check): the scope of the Overview's "Find new suggestions". */
export const unbucketedEmails = (state: ScoutState): Item[] =>
  state.items.items.filter(i => i.type === "email" && !hasBucket(state, i));

export interface SourceGroup { sourceId: string; label: string; items: Item[] }
/** No-bucket emails grouped by source account (label: the account email, else the source label, else the id). Groups ordered by newest email, rows newest first. */
export function groupBySource(items: Item[], sources: Source[]): SourceGroup[] {
  const by = new Map<string, Item[]>();
  for (const i of items) by.set(i.sourceId, [...(by.get(i.sourceId) ?? []), i]);
  const labelOf = (id: string): string => { const s = sources.find(x => x.id === id); return s ? sourceDisplayName(s, s.account.includes("@") ? s.account : s.label || s.account) : id; };
  return [...by].map(([sourceId, list]) => ({ sourceId, label: labelOf(sourceId), items: [...list].sort((a, b) => b.receivedAt - a.receivedAt) }))
    .sort((a, b) => b.items[0]!.receivedAt - a.items[0]!.receivedAt);
}

export interface BucketSuggestion { key: string; label: string; reason: string; itemIds: string[] }
const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "me.com", "proton.me", "protonmail.com"]);
/** The subject's leading topic: text before the first " | " or ":", with Re:/Fwd: stripped. */
const subjectPrefix = (title: string): string => {
  const t = title.replace(/^\s*((re|fwd?)\s*:\s*)+/i, "").trim();
  const cut = t.search(/\s\|\s|:/);
  return (cut > 0 ? t.slice(0, cut) : "").trim();
};
/** Pure, client-side clusters of >= 2 emails sharing a subject prefix, a sender address or a sender domain. Identical id sets are kept once (subject, then address, then domain); largest first, at most 5. */
export function suggestBucketsFromItems(items: Item[]): BucketSuggestion[] {
  const clusters = new Map<string, BucketSuggestion>();
  const add = (key: string, label: string, reason: string, i: Item) => {
    const c = clusters.get(key);
    if (c) c.itemIds.push(i.id); else clusters.set(key, { key, label, reason, itemIds: [i.id] });
  };
  for (const i of items) {
    const prefix = subjectPrefix(i.title);
    if (prefix.length >= 3) add(`subject:${prefix.toLowerCase()}`, prefix, `Subject starts with "${prefix}"`, i);
    const email = i.from?.email?.trim().toLowerCase();
    if (email) {
      add(`from:${email}`, i.from?.name?.trim() || email, `Same sender ${email}`, i);
      const domain = email.split("@")[1];
      if (domain && !FREE_MAIL.has(domain)) add(`domain:${domain}`, domain, `Same sender domain @${domain}`, i);
    }
  }
  const seen = new Set<string>();
  const kept: BucketSuggestion[] = [];
  const rank = (c: BucketSuggestion) => ["subject", "from", "domain"].indexOf(c.key.split(":")[0]!);
  for (const c of [...clusters.values()].sort((a, b) => rank(a) - rank(b))) {
    if (c.itemIds.length < 2) continue;
    const sig = [...c.itemIds].sort().join("|");
    if (seen.has(sig)) continue;
    seen.add(sig); kept.push(c);
  }
  return kept.sort((a, b) => b.itemIds.length - a.itemIds.length).slice(0, 5);
}

/** Gmail-style: bold while unread. Uses the provider UNREAD label when known, else the "new" status. */
export const isUnreadItem = (i: Item): boolean => (i.labels ? i.labels.includes("UNREAD") : i.status === "new");

const senderName = (i: Item): string => i.from?.name?.trim() || i.from?.email?.trim() || "";

/** Name suggestion for a bucket made from these emails: the most common sender, else the most common subject, else "New bucket". */
export function suggestBucketName(items: Item[]): string {
  const top = (values: string[]): string | undefined => {
    const counts = new Map<string, number>();
    for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
    let best: string | undefined, n = 0;
    for (const [v, c] of counts) if (c > n) { best = v; n = c; }
    return best;
  };
  const sender = top(items.map(senderName));
  if (sender) return sender.slice(0, 80);
  return (top(items.map(i => i.title.trim())) ?? "New bucket").slice(0, 80);
}

const STOP = new Set(["the", "and", "for", "your", "you", "with", "from", "this", "that", "are", "was", "has", "have", "new", "re", "fwd"]);
const tokens = (subject: string): string[] => subject.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** A word or two-word phrase every subject contains ("run failed"), or undefined. Prefers the phrase; ignores short, numeric and stop words. */
export function commonSubjectPhrase(subjects: string[]): string | undefined {
  if (subjects.length < 2) return undefined;
  const lists = subjects.map(tokens);
  const ok = (w: string, min: number) => w.length >= min && !STOP.has(w) && !/^\d+$/.test(w);
  const grams = (t: string[], n: number) => t.flatMap((_, i) => (i + n <= t.length && t.slice(i, i + n).every(w => ok(w, n === 1 ? 4 : 3)) ? [t.slice(i, i + n).join(" ")] : []));
  for (const n of [2, 1]) {
    const [first, ...rest] = lists.map(t => grams(t, n));
    const hit = first!.find(g => rest.every(r => r.includes(g)));
    if (hit) return hit;
  }
  return undefined;
}

/** Conditions matchBucket understands: the shared sender address (from is), else the shared sender domain (from is_in @domain), plus a shared subject phrase. */
export function conditionsFromItems(items: Item[], at: number): Condition[] {
  const out: Condition[] = [];
  const emails = items.map(i => i.from?.email?.trim().toLowerCase());
  if (emails.length && emails.every(e => !!e)) {
    const first = emails[0]!;
    const domains = emails.map(e => e!.split("@")[1]);
    if (emails.every(e => e === first)) out.push({ id: `c-${at}-1`, field: "from", op: "is", value: first });
    else if (domains.every(d => !!d && d === domains[0])) out.push({ id: `c-${at}-1`, field: "from", op: "is_in", value: `@${domains[0]}` });
  }
  const phrase = commonSubjectPhrase(items.map(i => i.title));
  if (phrase) out.push({ id: `c-${at}-2`, field: "subject_body", op: "mentions", value: phrase });
  return out;
}

const dedupeArchived = (list: ArchivedExample[]) => list.filter((a, i) => list.findIndex(x => x.messageId === a.messageId) === i);
/** Active Gmail sources that read the accounts the archived mail came from. */
const archivedSourceIds = (state: ScoutState, archived: ArchivedExample[]): string[] => {
  const accounts = new Set(archived.map(a => a.account.toLowerCase()));
  return state.items.sources.filter(s => !s.removed && s.kind === "gmail" && accounts.has(s.account.toLowerCase())).map(s => s.id);
};

/** A bucket has exactly one inbox: the account of the picked emails (callers refuse a selection spanning several), else the first account the archived mail came from. */
const oneInbox = (items: Item[], archivedIds: string[]): string[] => { const id = dominantSourceId(items) ?? archivedIds[0]; return id ? [id] : []; };

/** A saved-ready bucket for emails the user picked: they become its positive examples, their sources its When. Same shape `create_bucket` makes. */
export function bucketFromItems(state: ScoutState, items: Item[], at: number, archived: ArchivedExample[] = []): Bucket {
  const all = [...items, ...archivedAsItems(archived)];
  const name = suggestBucketName(all);
  const code = name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]!.toUpperCase()).join("") || "NB";
  const workspaces = [...new Set(items.map(i => i.workspaceId))];
  return {
    id: `bkt-${at}`, name, code, workspaceId: workspaces.length === 1 ? workspaces[0]! : null, enabled: oneInbox(items, archivedSourceIds(state, archived)).length > 0,
    priority: Math.max(0, ...state.buckets.buckets.map(x => x.priority)) + 1,
    trigger: "new_message", sourceIds: oneInbox(items, archivedSourceIds(state, archived)), conditions: { match: "all", rules: conditionsFromItems(all, at) },
    steps: [], stopIf: [], followThrough: false, createdAt: at, updatedAt: at, suggested: false,
    examples: { positive: items.map(i => i.id), negative: [], ...(archived.length ? { archived: dedupeArchived(archived) } : {}) },
  };
}
