/**
 * Suggested buckets, step 2: turn a mined candidate into a proposed Bucket (`suggested: true`, suggestion pending).
 * Pure and deterministic. Naming is deterministic from the cluster; no LLM call.
 */
import type { Bucket, BucketStep, MatchedSnapshot, Condition, Item, StepKind, Trigger } from "../types";
import { SUPPORTED_STEPS } from "../buckets/auto-model";
import { dominantSourceId } from "../model";
import { domainOf, emailOf, type Candidate, type ManualAction } from "./mine";

/** Past-tense verb for the summary: "You archived 21 of them." */
export const ACTION_VERB: Record<ManualAction, string> = { archive: "archived", ignore: "ignored", snooze: "snoozed", reply: "replied to", label: "labelled", delete: "deleted" };

/** Steps that repeat what the user did by hand. Only kinds in SUPPORTED_STEPS (the host can run them). */
export function stepsFor(action: ManualAction, bucketId: string, label?: string, alsoArchive = false): BucketStep[] {
  const raw: Omit<BucketStep, "id">[] =
    action === "archive" ? [{ kind: "archive", label: "Archive it", tool: "Gmail" }]
    : action === "delete" ? [{ kind: "archive", label: "Archive it", detail: "You deleted these in Gmail", tool: "Gmail" }]
    : action === "ignore" ? [{ kind: "archive", label: "Archive it", detail: "You ignored these in Scout", tool: "Gmail" }]
    // A snooze needs a time rule the owner picks, so it is never drafted for them.
    : action === "snooze" ? []
    // A draft step with no detail is unconfigured: the owner writes the reply text (the host uses it as the literal draft body). Candidates carry no proposed reply text.
    : action === "reply" ? [{ kind: "draft_reply", label: "Draft a reply", tool: "Gmail", asksIfUnsure: true }]
    // Hand-labelling is evidence for a bucket, not a request to create or apply a Gmail label: the user adds a "label" step themselves.
    : [...(alsoArchive ? [{ kind: "archive" as const, label: "Archive it", detail: "You archived these in Gmail", tool: "Gmail" }] : [])];
  return raw.filter(s => SUPPORTED_STEPS.has(s.kind as StepKind)).map((s, i) => ({ ...s, id: `${bucketId}-st${i + 1}` }));
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** "stripe.com" → "Stripe", "mail.notion.so" → "Notion". */
export function orgOfDomain(domain: string): string {
  const parts = domain.split(".").filter(Boolean);
  const core = parts.length >= 2 ? parts[parts.length - 2] : parts[0] ?? domain;
  return cap(core);
}
/** Who sent it, as a short display name: company, else the domain's organisation, else the name, else the address. */
export function senderName(item: Item): string {
  const d = domainOf(item.from?.email?.toLowerCase());
  if (item.from?.company) return item.from.company;
  if (d && !/^(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|aol|proton|protonmail|gmx)\./.test(d)) return orgOfDomain(d);
  return item.from?.name || item.from?.email || "unknown sender";
}

/** "A", "A and B", "A, B and C", "A, B, C, D and 2 more". */
export function listNames(names: string[], max = 4): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length > max) return `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Distinct sender names, most frequent first (ties alphabetical). */
export function sendersOf(items: Item[]): string[] {
  const n = new Map<string, number>();
  for (const i of items) { const s = senderName(i); n.set(s, (n.get(s) ?? 0) + 1); }
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([s]) => s);
}

function nounFor(items: Item[], count: number): string {
  const types = new Set(items.map(i => i.type));
  const one = types.size === 1 ? [...types][0] : undefined;
  const base = one === "email" || one === "email_draft" ? "email" : one === "slack" ? "Slack message" : one === "event" ? "invite" : one === "notification" ? "notification" : "item";
  return count === 1 ? base : `${base}s`;
}

/** Plain-words summary: "23 emails from Stripe, Notion, Figma and Vercel in the last 7 days. You archived 21 of them." */
export function summaryFor(c: Candidate, windowDays: number): string {
  const n = c.items.length;
  const days = windowDays === 1 ? "the last day" : `the last ${windowDays} days`;
  // Read from Gmail itself: "You labelled 14 emails from Stripe as “Receipts” and archived them (the last 7 days)."
  if (c.fromGmail && c.fromGmail * 2 >= c.actedSame) {
    const who = c.kind === "subject" ? `${nounFor(c.items, c.actedSame)} titled “${c.value}…” from ${listNames(sendersOf(c.items))}` : `${nounFor(c.items, c.actedSame)} from ${listNames(sendersOf(c.items))}`;
    const archivedAll = c.alsoArchived !== undefined && c.alsoArchived >= c.actedSame;
    const tail = c.action === "label" && c.alsoArchived ? (archivedAll ? " and archived them" : ` and archived ${c.alsoArchived} of them`) : "";
    const verb = c.action === "label" ? `labelled ${c.actedSame} ${who} as “${c.label ?? "Scout"}”` : `${ACTION_VERB[c.action]} ${c.actedSame} ${who}`;
    return `You ${verb}${tail} in Gmail (${days}).`;
  }
  const what = c.kind === "subject" ? `${nounFor(c.items, n)} titled “${c.value}…”` : nounFor(c.items, n);
  const verb = c.action === "label" && c.label ? `labelled “${c.label}”` : ACTION_VERB[c.action];
  return `${n} ${what} from ${listNames(sendersOf(c.items))} in ${days}. You ${verb} ${c.actedSame} of them.`;
}

/** Display name: "Archive Stripe emails", "Reply to Acme", "Clear “weekly digest from” emails". */
export function nameFor(c: Candidate): string {
  const who = c.kind === "subject" ? `“${c.value}”` : c.kind === "domain" ? orgOfDomain(c.value) : (sendersOf(c.items)[0] ?? c.value);
  const noun = nounFor(c.items, 2);
  switch (c.action) {
    case "archive": return `Archive ${who} ${noun}`;
    case "ignore": return `Clear ${who} ${noun}`;
    case "snooze": return `Snooze ${who} ${noun}`;
    case "reply": return `Reply to ${who}`;
    case "label": return `Label ${who} ${noun}`;
    case "delete": return `Clear ${who} ${noun}`;
  }
}

export function codeFor(c: Candidate): string {
  const base = c.kind === "domain" ? orgOfDomain(c.value) : c.kind === "from" || c.kind === "list" ? (sendersOf(c.items)[0] ?? c.value) : c.value;
  const words = base.replace(/[^\p{L}\p{N} ]+/gu, " ").split(/\s+/).filter(Boolean);
  const code = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "").slice(0, 2);
  return (code || "SG").toUpperCase();
}

export function conditionFor(c: Candidate, bucketId: string): Condition {
  const id = `${bucketId}-c1`;
  if (c.kind === "from") return { id, field: "from", op: "is", value: c.value };
  if (c.kind === "domain") return { id, field: "from", op: "is_in", value: `@${c.value}` };
  // No List-Id condition exists: a mailing list is matched by the addresses it was seen from (domains when there are many).
  if (c.kind === "list") {
    const emails = [...new Set(c.items.map(i => emailOf(i)).filter((e): e is string => !!e))].sort();
    const domains = [...new Set(emails.map(e => domainOf(e)).filter((d): d is string => !!d))].sort();
    return { id, field: "from", op: "is_in", value: (emails.length <= 6 ? emails : domains.map(d => `@${d}`)).join(", ") };
  }
  return { id, field: "subject_body", op: "contains", value: c.value };
}

function triggerFor(items: Item[]): Trigger {
  return items.every(i => i.type !== "event" && i.type !== "meeting") ? "new_message" : "any";
}

/** Small stable hash for ids: same pattern, same id. */
export function hashKey(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

const MATCHED_CAP = 50;
const snapshotOf = (items: Item[], action: ManualAction): MatchedSnapshot[] =>
  items.slice(0, MATCHED_CAP).map(i => ({ id: i.id, from: i.from?.name ?? i.from?.email ?? "Unknown sender", subject: i.title, receivedAt: new Date(i.receivedAt).toISOString(), action: ACTION_VERB[action] }));

const only = <T,>(xs: T[]): T | undefined => (new Set(xs).size === 1 ? xs[0] : undefined);

/** Proposed bucket for a candidate. `now` is ms epoch (detectedAt, createdAt). */
export function draftBucket(c: Candidate, opts: { now: number; windowDays: number; priority: number }): Bucket {
  const id = `sug-${hashKey(c.pattern)}`;
  // A bucket belongs to exactly one inbox: keep the account with the most matched emails and only its mail.
  const account = dominantSourceId(c.items);
  const items = [...c.items].filter(i => !account || i.sourceId === account).sort((a, b) => b.receivedAt - a.receivedAt || a.id.localeCompare(b.id));
  const ids = items.map(i => i.id);
  const summary = summaryFor({ ...c, items }, opts.windowDays);
  const steps = stepsFor(c.action, id, c.label, c.action === "label" && !!c.fromGmail && (c.alsoArchived ?? 0) >= c.actedSame * 0.8);
  const cond = conditionFor(c, id);
  const ws = only(items.map(i => i.workspaceId));
  const fromText = c.kind === "subject" ? listNames(sendersOf(items)) : c.kind === "domain" ? `anyone at ${c.value}` : c.kind === "list" ? `${listNames(sendersOf(items))} (mailing list ${c.value})` : c.value;
  return {
    id, name: nameFor(c), code: codeFor(c), description: summary,
    workspaceId: ws ?? null,
    enabled: false, priority: opts.priority, trigger: triggerFor(items),
    sourceIds: account ? [account] : [],
    conditions: { match: "all", rules: [cond] },
    steps, stopIf: [], followThrough: c.action === "reply",
    createdAt: opts.now, updatedAt: opts.now,
    suggested: true,
    suggestion: { pattern: c.pattern, summary, matchedItemIds: ids, matched: snapshotOf(items, c.action), detectedAt: new Date(opts.now).toISOString(), windowDays: opts.windowDays, status: "pending" },
    examples: { positive: ids, negative: [] },
    catches: { summary, from: fromText, ...(c.kind === "subject" ? { looksFor: `“${c.value}”` } : {}) },
    whenText: c.kind === "subject" ? `subject starts “${c.value}”` : `from ${fromText}`,
    doText: steps.map(s => s.label).join(", then "),
  };
}
