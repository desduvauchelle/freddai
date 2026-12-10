/**
 * Suggested buckets, step 1: candidate mining. Pure and deterministic: no clock, no host, no React.
 * Looks at the last 7 days of inflow (never more), keeps the items no existing bucket catches, groups them
 * by sender address, sender domain and subject pattern, and keeps the groups where the user did the same
 * thing by hand to most of them.
 */
import type { Bucket, Decision, InflowCheck, Item, Source } from "../types";
import { matchBucket } from "../model";
import type { HistorySignal } from "./history";

export const DAY_MS = 86_400_000;
/** Hard cap on the look-back window (Denis: never more than 7 days). */
export const MAX_WINDOW_DAYS = 7;
/** A pattern needs at least this many items the user acted on by hand… */
export const MIN_ACTED_ITEMS = 5;
/** …and at least this share of them must have received the same action. */
export const MIN_SAME_ACTION_SHARE = 0.8;
/** A later candidate is dropped when this share of its items already belongs to a better candidate. */
export const MAX_OVERLAP_SHARE = 0.5;

/**
 * What the user did by hand to an item. Read from (in order) the item timeline written by Scout
 * ("Archived by you", "Ignored by you", …), the latest inflow-check decision, a sent/approved draft,
 * then the item status. `label` has no producer yet (Scout records no manual labelling).
 */
export type ManualAction = "archive" | "ignore" | "snooze" | "reply" | "label" | "delete";
export interface ActionOf {
  action: ManualAction;
  /** For `label`: the label name. */
  label?: string;
  /** Read from Gmail history (labels, archive, sent mail) rather than from Scout's own records. */
  gmail?: boolean;
  /** Gmail history only: the message also left the inbox (so a `label` action was label-and-archive). */
  archived?: boolean;
}

/** Most specific wins when one message has several actions (Gmail history: replied > label > archived > deleted). */
const ACTION_RANK: Record<ManualAction, number> = { reply: 5, label: 4, archive: 3, delete: 2, ignore: 1, snooze: 0 };
const better = (a: ActionOf | undefined, b: ActionOf | undefined): ActionOf | undefined => !a ? b : !b ? a : ACTION_RANK[b.action] > ACTION_RANK[a.action] ? b : a;

export type PatternKind = "from" | "domain" | "list" | "subject";
/** On a tie the domain wins (it also catches new senders from the same organisation), then the address, then the subject. */
const KIND_RANK: Record<PatternKind, number> = { domain: 0, list: 1, from: 2, subject: 3 };

export interface Candidate {
  /** Stable key, also stored as `suggestion.pattern`: "domain:stripe.com", "from:news@x.com", "subject:your receipt from". */
  pattern: string;
  kind: PatternKind;
  /** The address, domain or subject phrase. */
  value: string;
  items: Item[];
  action: ManualAction;
  label?: string;
  /** Items that got `action`. */
  actedSame: number;
  /** Of those, how many were read from Gmail history (the rest are Scout-side actions). */
  fromGmail?: number;
  /** Of those, how many also left the inbox (label-and-archive). */
  alsoArchived?: number;
  /** Items with any manual action. */
  acted: number;
}

/** Free-mail domains say nothing about the sender's organisation: only the address is used for them. */
const FREEMAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "gmx.com"]);

const TIMELINE_ACTIONS: [RegExp, ManualAction][] = [
  [/^archived by you$/i, "archive"],
  [/^marked done by you$/i, "archive"],
  [/^ignored by you$/i, "ignore"],
  [/^dismissed by you$/i, "ignore"],
  [/^snoozed by you$/i, "snooze"],
  [/^replied by you$/i, "reply"],
];
const LABEL_RE = /^labell?ed (.+) by you$/i;
const DECISION_ACTIONS: Partial<Record<Decision, ManualAction>> = { ignore: "ignore", not_now: "snooze" };

/** Latest decision per item over every inflow check. */
export function latestDecisions(checks: InflowCheck[]): Map<string, Decision> {
  const out = new Map<string, { action: Decision; at: number }>();
  for (const c of checks) for (const d of c.decisions) { const prev = out.get(d.itemId); if (!prev || d.at >= prev.at) out.set(d.itemId, { action: d.action, at: d.at }); }
  return new Map([...out].map(([id, d]) => [id, d.action]));
}

/** What the user did to `item` by hand, or null when nothing is recorded. */
export function manualActionOf(item: Item, decision?: Decision): ActionOf | null {
  const timeline = [...(item.timeline ?? [])].sort((a, b) => b.at - a.at);
  for (const t of timeline) {
    const label = t.label.trim();
    const m = LABEL_RE.exec(label);
    if (m) return { action: "label", label: m[1].replace(/^["“'‘]|["”'’]$/g, "") };
    const hit = TIMELINE_ACTIONS.find(([re]) => re.test(label));
    if (hit) return { action: hit[1] };
  }
  if (item.draft && (item.draft.status === "sent" || item.draft.status === "approved")) return { action: "reply" };
  if (decision === "approve" && item.draft) return { action: "reply" };
  const fromDecision = decision ? DECISION_ACTIONS[decision] : undefined;
  if (fromDecision) return { action: fromDecision };
  if (item.status === "ignored") return { action: "ignore" };
  if (item.status === "snoozed") return { action: "snooze" };
  // "done" with no timeline entry: the panel's Mark done / Archive. Read as archive (the closest provider step).
  if (item.status === "done") return { action: "archive" };
  return null;
}

/** Lowercase subject without Re:/Fwd:, first three words before any word with a digit. Null when too short to mean anything. */
export function subjectPhrase(title: string): string | null {
  let t = title.trim().toLowerCase();
  for (let i = 0; i < 5 && /^(re|fwd?|fw|aw|tr)\s*:\s*/.test(t); i++) t = t.replace(/^(re|fwd?|fw|aw|tr)\s*:\s*/, "");
  const words: string[] = [];
  for (const w of t.split(/\s+/).filter(Boolean)) {
    if (/\d/.test(w)) break;
    const clean = w.replace(/[^\p{L}'&-]+/gu, "");
    if (!clean) break;
    words.push(clean);
    if (words.length === 3) break;
  }
  const phrase = words.join(" ");
  return words.length >= 2 && phrase.length >= 8 ? phrase : null;
}

export const emailOf = (item: Item): string | undefined => item.from?.email?.trim().toLowerCase() || undefined;
export const domainOf = (email: string | undefined): string | undefined => email?.includes("@") ? email.split("@").pop() || undefined : undefined;

/** Pattern keys an item belongs to. */
export function patternsOf(item: Item, listId?: string): { pattern: string; kind: PatternKind; value: string }[] {
  const out: { pattern: string; kind: PatternKind; value: string }[] = [];
  if (listId) out.push({ pattern: `list:${listId}`, kind: "list", value: listId });
  const email = emailOf(item);
  if (email) out.push({ pattern: `from:${email}`, kind: "from", value: email });
  const domain = domainOf(email);
  if (domain && !FREEMAIL.has(domain)) out.push({ pattern: `domain:${domain}`, kind: "domain", value: domain });
  const phrase = subjectPhrase(item.title);
  if (phrase) out.push({ pattern: `subject:${phrase}`, kind: "subject", value: phrase });
  return out;
}

/** Patterns a candidate is also covered by: an address is covered by its domain's suggestion. */
export function coveringPatterns(c: Pick<Candidate, "pattern" | "kind" | "value">): string[] {
  const d = c.kind === "from" ? domainOf(c.value) : undefined;
  return d ? [c.pattern, `domain:${d}`] : [c.pattern];
}

/** Buckets that count as "existing": accepted (not suggested), not a dismissed suggestion. */
export const existingBuckets = (buckets: Bucket[]): Bucket[] => buckets.filter(b => !b.suggested && b.suggestion?.status !== "dismissed");

export interface MineInput {
  items: Item[];
  buckets: Bucket[];
  checks: InflowCheck[];
  sources: Source[];
  now: number;
  /** Clamped to 1..MAX_WINDOW_DAYS. */
  windowDays?: number;
  /** What the user did in Gmail itself (labels, archive, replies). Merged with the Scout-side items, deduped by message id. */
  signals?: HistorySignal[];
}

export type SkipReason = "below_min_items" | "below_same_action" | "pattern_pending" | "pattern_dismissed" | "pattern_approved" | "overlaps_better_candidate" | "cap_reached";

export interface MineResult {
  windowDays: number;
  cutoff: number;
  /** Items received inside the window. */
  scanned: number;
  /** Of those, not caught by an existing bucket and not already in a pending suggestion. */
  uncaught: number;
  /** Of those, with a recorded manual action. */
  withAction: number;
  /** Gmail history signals inside the window, after dedupe (0 when none were given). */
  signalsInWindow: number;
  /** Of those, how many were new to Scout (not an existing item). */
  signalsOnly: number;
  /** Candidates that passed the thresholds and every exclusion, best first. */
  candidates: Candidate[];
  /** Pattern keys skipped, with why (only patterns with at least one acted item). */
  skipped: { pattern: string; reason: SkipReason }[];
}

export const clampWindow = (days: number | undefined): number => Math.max(1, Math.min(MAX_WINDOW_DAYS, Math.floor(days ?? MAX_WINDOW_DAYS)));


/** The action a Gmail message shows (replied > label > archived > deleted), or null for read/starred/untouched. `labelCounts` picks the commonest label when a message has several. */
export function signalAction(sig: HistorySignal, labelCounts: Map<string, number> = new Map()): ActionOf | null {
  const labels = sig.actions.flatMap(a => typeof a === "object" ? [a.label] : []);
  const archived = sig.actions.includes("archived");
  if (sig.actions.includes("replied")) return { action: "reply", gmail: true, archived };
  if (labels.length) {
    const label = [...labels].sort((a, b) => (labelCounts.get(b.toLowerCase()) ?? 0) - (labelCounts.get(a.toLowerCase()) ?? 0) || a.localeCompare(b))[0];
    return { action: "label", label, gmail: true, archived };
  }
  if (archived) return { action: "archive", gmail: true };
  if (sig.actions.includes("deleted")) return { action: "delete", gmail: true };
  return null;
}

/** Scout never lists mail it has not pulled: a signal with no matching item becomes a minimal email item. */
export const signalItemId = (s: Pick<HistorySignal, "sourceId" | "messageId">): string => `gmail:${s.sourceId}:${s.messageId}`;
function itemFromSignal(s: HistorySignal, sources: Source[]): Item {
  const src = sources.find(x => x.id === s.sourceId);
  return {
    id: signalItemId(s), sourceId: s.sourceId, externalId: s.messageId, type: "email", title: s.subject, workspaceId: src?.workspaceId ?? "",
    status: "new", lane: "focus", receivedAt: s.receivedAt, from: { name: s.fromName || s.from, email: s.from }, followThrough: false, pinned: false,
    data: { kind: "email", account: src?.account ?? "", thread: [] },
  };
}

/** Signals inside the window, one per (source, message). */
export function signalsInWindow(signals: HistorySignal[] | undefined, cutoff: number, now: number): HistorySignal[] {
  const seen = new Set<string>();
  return (signals ?? []).filter(s => s.receivedAt >= cutoff && s.receivedAt <= now && !seen.has(signalItemId(s)) && !!seen.add(signalItemId(s)));
}

/** Tally of an action over `items`: winning key's count, how many of those were Gmail-read and also archived. */
/** Dominant manual action among `items`. */
function tally(items: Item[], acts: Map<string, ActionOf>): { action: ManualAction; label?: string; same: number; acted: number; gmail: number; archived: number } | null {
  const counts = new Map<string, { a: ActionOf; n: number; gmail: number; archived: number }>();
  let acted = 0;
  for (const it of items) {
    const a = acts.get(it.id);
    if (!a) continue;
    acted++;
    const k = a.action === "label" ? `label:${(a.label ?? "").toLowerCase()}` : a.action;
    const cur = counts.get(k);
    counts.set(k, { a, n: (cur?.n ?? 0) + 1, gmail: (cur?.gmail ?? 0) + (a.gmail ? 1 : 0), archived: (cur?.archived ?? 0) + (a.archived ? 1 : 0) });
  }
  const best = [...counts.entries()].sort((x, y) => y[1].n - x[1].n || x[0].localeCompare(y[0]))[0];
  return best ? { action: best[1].a.action, label: best[1].a.label, same: best[1].n, acted, gmail: best[1].gmail, archived: best[1].archived } : null;
}

/** Candidate mining. Pure: same input, same output. */
export function mineCandidates(input: MineInput): MineResult {
  const windowDays = clampWindow(input.windowDays);
  const cutoff = input.now - windowDays * DAY_MS;
  // Gmail history: dedupe by message id against Scout's own items, add the rest as minimal items.
  const sigs = signalsInWindow(input.signals, cutoff, input.now);
  const labelCounts = new Map<string, number>();
  for (const s of sigs) for (const a of s.actions) if (typeof a === "object") labelCounts.set(a.label.toLowerCase(), (labelCounts.get(a.label.toLowerCase()) ?? 0) + 1);
  const byExternal = new Map<string, Item>();
  for (const i of input.items) { byExternal.set(`${i.sourceId}:${i.externalId ?? i.id}`, i); if (i.externalId) byExternal.set(`${i.sourceId}:${i.id}`, i); }
  const sigActs = new Map<string, ActionOf>();
  const listIds = new Map<string, string>();
  const extra: Item[] = [];
  for (const s of sigs) {
    const existing = byExternal.get(`${s.sourceId}:${s.messageId}`);
    const it = existing ?? itemFromSignal(s, input.sources);
    if (!existing) extra.push(it);
    if (s.listId) listIds.set(it.id, s.listId.toLowerCase());
    const a = signalAction(s, labelCounts);
    if (a) sigActs.set(it.id, better(sigActs.get(it.id), a)!);
  }
  const inWindow = [...input.items, ...extra].filter(i => i.receivedAt >= cutoff && i.receivedAt <= input.now);
  const existing = existingBuckets(input.buckets).filter(b => b.enabled);
  const existingIds = new Set(existingBuckets(input.buckets).map(b => b.id));
  const ctx = { items: { sources: input.sources } };
  const pending = input.buckets.filter(b => b.suggestion?.status === "pending" && b.suggested);
  const inPending = new Set(pending.flatMap(b => b.suggestion!.matchedItemIds));
  const caught = (i: Item) => (i.ownerBucketId !== undefined && existingIds.has(i.ownerBucketId)) || existing.some(b => matchBucket({ ...b, skillCheck: undefined }, i, ctx).matches);
  const uncaught = inWindow.filter(i => !inPending.has(i.id) && !caught(i));

  const decisions = latestDecisions(input.checks);
  const acts = new Map<string, ActionOf>();
  for (const i of uncaught) {
    const a = better(sigActs.get(i.id), manualActionOf(i, decisions.get(i.id)) ?? undefined);
    if (a) acts.set(i.id, a);
  }

  const statusOf = new Map<string, SkipReason>();
  for (const b of input.buckets) {
    const p = b.suggestion?.pattern;
    if (!p) continue;
    const r: SkipReason = b.suggestion!.status === "dismissed" ? "pattern_dismissed" : b.suggestion!.status === "approved" ? "pattern_approved" : "pattern_pending";
    if (statusOf.get(p) !== "pattern_dismissed") statusOf.set(p, r);
  }

  const groups = new Map<string, { kind: PatternKind; value: string; items: Item[] }>();
  for (const i of uncaught) for (const p of patternsOf(i, listIds.get(i.id))) {
    const g = groups.get(p.pattern) ?? { kind: p.kind, value: p.value, items: [] };
    g.items.push(i);
    groups.set(p.pattern, g);
  }

  const skipped: MineResult["skipped"] = [];
  const passing: Candidate[] = [];
  for (const [pattern, g] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const t = tally(g.items, acts);
    if (!t) continue;
    if (t.acted < MIN_ACTED_ITEMS || t.same < MIN_ACTED_ITEMS) { skipped.push({ pattern, reason: "below_min_items" }); continue; }
    if (t.same / t.acted < MIN_SAME_ACTION_SHARE) { skipped.push({ pattern, reason: "below_same_action" }); continue; }
    const blocked = coveringPatterns({ pattern, kind: g.kind, value: g.value }).map(p => statusOf.get(p)).find(Boolean);
    if (blocked) { skipped.push({ pattern, reason: blocked }); continue; }
    // Same items under another key: if most of them already sit under a suggested/dismissed pattern, stay quiet.
    const itemBlocks = g.items.map(i => patternsOf(i, listIds.get(i.id)).map(p => statusOf.get(p.pattern)).find(Boolean)).filter((r): r is SkipReason => !!r);
    if (itemBlocks.length > g.items.length * MAX_OVERLAP_SHARE) { skipped.push({ pattern, reason: itemBlocks.includes("pattern_dismissed") ? "pattern_dismissed" : itemBlocks[0] }); continue; }
    passing.push({ pattern, kind: g.kind, value: g.value, items: g.items, action: t.action, label: t.label, actedSame: t.same, acted: t.acted, fromGmail: t.gmail, alsoArchived: t.archived });
  }

  // Greedy: biggest first; a later candidate keeps only unclaimed items and must still pass the thresholds.
  passing.sort((a, b) => b.actedSame - a.actedSame || KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.pattern.localeCompare(b.pattern));
  const claimed = new Set<string>();
  const candidates: Candidate[] = [];
  for (const c of passing) {
    const free = c.items.filter(i => !claimed.has(i.id));
    if (free.length < c.items.length * (1 - MAX_OVERLAP_SHARE)) { skipped.push({ pattern: c.pattern, reason: "overlaps_better_candidate" }); continue; }
    const t = tally(free, acts);
    if (!t || t.same < MIN_ACTED_ITEMS || t.same / t.acted < MIN_SAME_ACTION_SHARE || t.action !== c.action) { skipped.push({ pattern: c.pattern, reason: "overlaps_better_candidate" }); continue; }
    const kept: Candidate = { ...c, items: free, actedSame: t.same, acted: t.acted, label: t.label, fromGmail: t.gmail, alsoArchived: t.archived };
    candidates.push(kept);
    for (const i of free) claimed.add(i.id);
  }

  return { windowDays, cutoff, scanned: inWindow.length, uncaught: uncaught.length, withAction: acts.size, signalsInWindow: sigs.length, signalsOnly: extra.length, candidates, skipped };
}
