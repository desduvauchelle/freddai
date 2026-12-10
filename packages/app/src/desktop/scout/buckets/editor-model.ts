/** Pure draft helpers (new bucket from an item, step defaults). No React, no IO, no clock. */
import type { Bucket, BucketStep, Condition, ConditionField, ConditionOp, Item, ScoutState, SnoozeRule, StepKind } from "../types";
import { defaultBucketSourceIds } from "../model";

let counter = 0;
export const uid = (prefix: string): string => `${prefix}-${Date.now().toString(36)}${(counter++).toString(36)}`;

/** Hint shown in the instructions box of an `update_note` step. */
/** Placeholder of the "What to highlight" box of a `feed` step. */
export const FEED_HIGHLIGHT_HINT = "e.g. amounts due, deadlines, anything I need to reply to";
export const NOTE_INSTRUCTIONS_HINT = "Instructions for what to keep, drop and how to write it";
export interface StepDef { kind: StepKind; label: string; detail?: string; tool?: string; verb: string }
/** What the "+ Add step" menu offers, in order. */
export const STEP_DEFS: StepDef[] = [
  { kind: "label", label: "Add label", tool: "Gmail", verb: "labels it" },
  { kind: "draft_reply", label: "Draft a reply", tool: "Skill", verb: "drafts a reply" },
  { kind: "send", label: "Send", detail: "", tool: "Gmail", verb: "sends it" },
  { kind: "file_ticket", label: "File a ticket", tool: "Linear", verb: "files a ticket" },
  { kind: "archive", label: "Archive", tool: "Gmail", verb: "archives it" },
  { kind: "delete", label: "Delete", detail: "Moves the email to Gmail's Trash. Not a permanent delete.", tool: "Gmail", verb: "moves it to Trash" },
  { kind: "unsubscribe", label: "Unsubscribe", detail: "Uses the sender's unsubscribe link. Can't be undone.", tool: "Gmail", verb: "unsubscribes" },
  { kind: "create_task", label: "Add as task", detail: "Turns the item into a task in its workspace.", tool: "Scout", verb: "adds it as a task" },
  { kind: "update_note", label: "Keep a note updated", detail: "", tool: "Scout", verb: "keeps a note updated" },
  { kind: "feed", label: "Show in Feed", detail: "", tool: "Scout", verb: "adds a summary to your Feed" },
  { kind: "forward", label: "Forward", detail: "", tool: "Gmail", verb: "forwards it" },
  { kind: "notify", label: "Notify me", verb: "notifies you" },
  { kind: "add_crm", label: "Add to Lucy CRM", tool: "Lucy CRM", verb: "adds it to Lucy CRM" },
  { kind: "snooze", label: "Snooze until", verb: "snoozes it" },
  { kind: "log", label: "Log it", verb: "logs it" },
  { kind: "custom", label: "Custom", verb: "does something custom" },
];
/** The old default detail of a Draft-reply step. The host uses a draft step's detail as the LITERAL draft body, so this text must never count as configured. */
export const LEGACY_DRAFT_PLACEHOLDER = "Skill, in my voice. Never sent without my OK.";
/** Every placeholder text a draft step has carried as `detail` in the past; none of them is a real reply. */
export const LEGACY_DRAFT_PLACEHOLDERS: readonly string[] = [LEGACY_DRAFT_PLACEHOLDER, "Waits for your OK"];
export const LABEL_NAME_REQUIRED = "Enter the label name";
export const DRAFT_TEXT_REQUIRED = "Write the reply text";
/** The text a label (name) or draft-reply (body) step is configured with; the legacy placeholder reads as empty. */
export const stepConfigText = (s: Pick<BucketStep, "kind" | "detail">): string => {
  const d = s.detail ?? "";
  return s.kind === "draft_reply" && LEGACY_DRAFT_PLACEHOLDERS.includes(d.trim()) ? "" : d;
};
export const FORWARD_RECIPIENT_REQUIRED = "Add at least one recipient";
export const SEND_TEXT_REQUIRED = "Write the message text, or add a Draft a reply step above this one";
export const SNOOZE_AT_FUTURE = "Pick a date and time in the future";
export const SNOOZE_RULES: readonly SnoozeRule[] = ["later_today", "tomorrow_morning", "next_week", "at"];
export const SNOOZE_RULE_LABEL: Record<SnoozeRule, string> = { later_today: "Later today", tomorrow_morning: "Tomorrow morning", next_week: "Next week", at: "A specific date and time" };
/** Plain-language rule of a snooze step, lower case: "until tomorrow morning". The specific time is formatted by the caller. */
export const SNOOZE_RULE_PHRASE: Record<Exclude<SnoozeRule, "at">, string> = { later_today: "later today", tomorrow_morning: "tomorrow morning", next_week: "next week" };
export const SNOOZE_SCOUT_ONLY = "Scout only: the email stays in your inbox";
export const SEND_WAITS = "Sending always waits for your OK";
export const FORWARD_WAITS = "Forwarding always waits for your OK";
export const AUTOMATIC_SEND_NOTE = "Sending and forwarding always wait for your OK, even in Automatic";
const pad2 = (n: number) => String(n).padStart(2, "0");
/** Epoch ms -> the value of a datetime-local input, in the user's local time. */
export function toLocalInput(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
/** The value of a datetime-local input (local time) -> epoch ms; undefined when empty or invalid. */
export function fromLocalInput(v: string): number | undefined {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isNaN(t) ? undefined : t;
}
/** Recipients typed as free text: split on commas, semicolons, spaces and newlines; empties dropped, duplicates removed. */
export function parseRecipients(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map(x => x.trim()).filter(Boolean))];
}
/** A plain address check: something, an @, something. */
export const isEmailAddress = (a: string): boolean => /^[^\s@<>]+@[^\s@<>]+$/.test(a);
/** True when an enabled Draft a reply step comes before the step at `index`. */
export const hasPrecedingDraft = (steps: readonly BucketStep[], index: number): boolean => steps.slice(0, index).some(x => x.kind === "draft_reply" && x.enabled !== false);
/** True when the enabled steps include one that sends mail out (send or forward). */
export const hasOutgoingStep = (b: Pick<Bucket, "steps">): boolean => b.steps.some(s => s.enabled !== false && (s.kind === "send" || s.kind === "forward"));
/** Why a forward step's recipients are invalid, or undefined. */
export function recipientsProblem(recipients: readonly string[] | undefined): string | undefined {
  if (!recipients?.length) return FORWARD_RECIPIENT_REQUIRED;
  const bad = recipients.find(r => !isEmailAddress(r));
  return bad ? `"${bad}" is not an email address (it needs an @)` : undefined;
}
/**
 * Enabled steps with nothing (valid) configured: they could never run, so saving is blocked and the editor says which step.
 * `now` is only used for a snooze at a fixed time: it must lie in the future (checked when the bucket is saved, not when it runs).
 */
export function stepConfigProblems(b: Pick<Bucket, "steps">, now: number = Date.now()): { stepId: string; message: string }[] {
  const out: { stepId: string; message: string }[] = [];
  b.steps.forEach((s, i) => {
    if (s.enabled === false) return;
    const add = (m: string) => out.push({ stepId: s.id, message: `Step "${s.label}": ${m}` });
    if (s.kind === "label" && !stepConfigText(s).trim()) add(LABEL_NAME_REQUIRED);
    if (s.kind === "draft_reply" && !stepConfigText(s).trim()) add(DRAFT_TEXT_REQUIRED);
    if (s.kind === "send" && !(s.detail ?? "").trim() && !hasPrecedingDraft(b.steps, i)) add(SEND_TEXT_REQUIRED);
    if (s.kind === "forward") { const m = recipientsProblem(s.recipients); if (m) add(m); }
    if (s.kind === "snooze" && s.snoozeRule === "at" && !(typeof s.snoozeAt === "number" && s.snoozeAt > now)) add(SNOOZE_AT_FUTURE);
  });
  return out;
}
const defFor = (kind: StepKind): StepDef | undefined => STEP_DEFS.find(d => d.kind === kind);

export function newStep(kind: StepKind): BucketStep {
  const d = defFor(kind);
  return { id: uid("s"), kind, label: d?.label ?? kind, detail: d?.detail, tool: d?.tool, asksIfUnsure: kind === "draft_reply" ? true : undefined, ...(kind === "snooze" ? { snoozeRule: "tomorrow_morning" as const } : {}), ...(kind === "forward" ? { recipients: [] } : {}) };
}
export const newCondition = (field: ConditionField = "from", op: ConditionOp = "is", value = ""): Condition => ({ id: uid("c"), field, op, value });

/** Two-letter badge from a name: "Support email" -> "SE", "Newsletters" -> "NE". */
export function codeFor(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "NB";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

/** `selectedSourceId`: the mail account selected in the inbox. The bucket belongs to it (else the first Gmail source, else none). */
export function newDraft(state: ScoutState, now: number, selectedSourceId?: string): Bucket {
  return {
    id: uid("b"), name: "", code: "NB", workspaceId: null, enabled: false, priority: state.buckets.buckets.length, trigger: "new_message",
    sourceIds: defaultBucketSourceIds(state.items.sources, selectedSourceId), conditions: { match: "all", rules: [] }, steps: [], stopIf: [], followThrough: true, createdAt: now, updatedAt: now,
  };
}

/** A new bucket prefilled from one item: its workspace, source and sender. */
export function fromItemDraft(state: ScoutState, item: Item, now: number): Bucket {
  const base = newDraft(state, now);
  const who = item.from?.email ?? item.from?.name;
  return {
    ...base, workspaceId: item.workspaceId, sourceIds: item.sourceId ? [item.sourceId] : [],
    conditions: { match: "all", rules: who ? [newCondition("from", "is", who)] : [] },
  };
}
