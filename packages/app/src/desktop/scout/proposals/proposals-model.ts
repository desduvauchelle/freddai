import type { ActionPreview, ActionSupport, Proposal, PropState, StepResult } from "../auto-api";
import { dateTimeText } from "../item/header";
import { endedWithoutRunning, unsubscribeNote } from "../rules/run-log-model";

/** A host proposal plus the issue's sighting count, when the host provides it. */
export type ProposalView = Proposal & { occurrences?: number };

export const TERMINAL_STATES: readonly PropState[] = ["executed", "partial", "failed", "rejected", "stale", "undone"];
export const isTerminal = (s: PropState): boolean => TERMINAL_STATES.includes(s);
/** Proposals the host has finished acting on in a way that ran something. */
export const RAN_STATES: readonly PropState[] = ["executed", "partial"];

const SEND_RE = /send|forward|reply|email|mail/i;
/** "Approve & send" when any action sends or forwards, else "Approve". */
export function primaryLabel(actions: ActionPreview[]): string {
  return actions.some(a => SEND_RE.test(a.kind) || SEND_RE.test(a.tool ?? "")) ? "Approve & send" : "Approve";
}

export const supportLabel = (s: ActionSupport): string => (s === "enforced" ? "Enforced" : s === "internal" ? "Internal" : "Needs you");

/** The skill a `use_skill` action runs (`args.skill`). */
export function skillOf(a: Pick<ActionPreview, "args">): string | undefined {
  const s = a.args && typeof a.args === "object" ? (a.args as { skill?: unknown }).skill : undefined;
  return typeof s === "string" && s ? s : undefined;
}

/** "step · tool · account → destination" */
export function actionLine(a: ActionPreview): string {
  if (a.kind === "use_skill") return `Skill: ${skillOf(a) ?? "unknown skill"}`;
  return `${a.step_id} · ${a.tool ?? a.kind} · ${a.account ?? "no account"} → ${a.destination ?? "no destination"}`;
}

export function argsText(args: unknown): string {
  if (args == null) return "";
  if (typeof args === "string") return args;
  try { return JSON.stringify(args, null, 2); } catch { return String(args); }
}

export type StepTone = "done" | "held" | "failed" | "uncertain" | "running" | "pending" | "needs_you";
export function stepTone(state: string | undefined): StepTone {
  switch (state) {
    case "executed": return "done";
    case "held": return "held";
    case "failed": return "failed";
    case "uncertain": return "uncertain";
    case "running": return "running";
    case "unsupported": return "needs_you";
    default: return "pending";
  }
}
export const STEP_LABEL: Record<StepTone, string> = { done: "Done", held: "Held", failed: "Failed", uncertain: "Uncertain", running: "Running", pending: "Waiting", needs_you: "Needs you" };

/** True while a proposal needs the owner: pending, or stale after a bucket edit (re-approve). A stale proposal whose "only after read" deferral ended without running needs nobody. */
export const awaitsOwner = (p: Pick<Proposal, "state" | "results" | "held_reason">): boolean => p.state === "pending" || (p.state === "stale" && !endedWithoutRunning(p));
/** The state word for a proposal: "Not run" for an ended deferral, else STATE_LABEL. */
export const stateLabel = (p: Pick<Proposal, "state" | "results" | "held_reason">): string => endedWithoutRunning(p) ? "Not run" : STATE_LABEL[p.state];

export const STATE_LABEL: Record<PropState, string> = {
  pending: "Waiting for your OK", approved: "Approved, starting", rejected: "Ignored", stale: "Out of date", executing: "Running",
  executed: "Done", partial: "Done, some steps need you", failed: "Failed", undone: "Restored to inbox",
};

/** Short label per action kind for the action chain ("Unsubscribe → Archive"). Unknown kinds show the raw kind. */
export const ACTION_LABEL: Record<string, string> = {
  archive: "Archive", delete: "Delete", unsubscribe: "Unsubscribe", draft_reply: "Draft reply", label: "Label", create_task: "Add as task", update_note: "Update note", use_skill: "Use skill",
  send: "Send", forward: "Forward", notify: "Notify", log: "Log", read_thread: "Read thread", match_issue: "Match issue", snooze: "Snooze",
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const SNOOZE_TEXT: Record<string, string> = { later_today: "later today", tomorrow_morning: "tomorrow morning", next_week: "next week" };

/** The rule text of a snooze before it runs: "Snooze until tomorrow morning" (args `{ rule, at? }`). */
export function snoozeRuleText(args: unknown): string {
  const a = obj(args);
  const at = num(a.at);
  if (a.rule === "at" || (!str(a.rule) && at !== undefined)) return at !== undefined ? `Snooze until ${dateTimeText(at)}` : "Snooze until a set time";
  const t = typeof a.rule === "string" ? SNOOZE_TEXT[a.rule] : undefined;
  return t ? `Snooze until ${t}` : "Snooze";
}

/**
 * One human line for a read_thread / match_issue / snooze / notify / send / forward step: what it will do (no result yet) or what it did (`result` with evidence).
 * Undefined for every other kind and when the host gave nothing to say.
 */
export function stepSummary(a: Pick<ActionPreview, "kind" | "args">, result?: Pick<StepResult, "state" | "evidence">): string | undefined {
  const ev = result?.state === "executed" ? obj(result.evidence) : undefined;
  switch (a.kind) {
    case "read_thread": { const n = num(ev?.messages); return ev ? `Read the thread${n !== undefined ? ` (${n} ${n === 1 ? "message" : "messages"})` : ""}` : "Read the whole thread"; }
    case "match_issue": {
      if (!ev) return "Match it to an open issue, or open a new one";
      const title = str(ev.title) ?? "issue", n = num(ev.count);
      return ev.created === true || ev.matched_by === "new" ? `Opened issue "${title}"` : `Joined issue "${title}"${n !== undefined ? ` (${n} ${n === 1 ? "email" : "emails"})` : ""}`;
    }
    case "snooze": { const until = num(ev?.until); return ev ? (until !== undefined ? `Snoozed until ${dateTimeText(until)}` : "Snoozed") : snoozeRuleText(a.args); }
    case "notify": return ev ? "Notified you" : "Notify you";
    case "send": case "forward": {
      const m = outgoingMail(a);
      const to = m?.to.join(", ");
      if (!ev) return m ? `${m.mode === "forward" ? "Forward to" : "Reply to"} ${to || "no recipient"}` : undefined;
      return `${a.kind === "forward" ? "Forwarded to" : "Replied to"} ${to || "the recipients"}${ev.queued === true ? " (queued)" : ""}`;
    }
    default: return undefined;
  }
}

/** A send or forward action as the owner must see it before approving: exact recipients, subject, full body. */
export interface OutgoingMail { mode: "reply" | "forward"; to: string[]; /** Absent when the host sent no subject: show "Re: original subject". */ subject?: string; body: string }
export const OUTGOING_UNDO_TEXT = "A sent email cannot be undone.";
export function outgoingMail(a: Pick<ActionPreview, "kind" | "args">): OutgoingMail | undefined {
  if (a.kind !== "send" && a.kind !== "forward") return undefined;
  const args = obj(a.args);
  const to = Array.isArray(args.to) ? args.to.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
  return { mode: a.kind === "forward" ? "forward" : "reply", to, ...(str(args.subject) ? { subject: str(args.subject) } : {}), body: typeof args.body === "string" ? args.body : "" };
}

/** `update_note` actions carry what changed in `args.note_summary`. */
export function noteSummary(a: Pick<ActionPreview, "kind" | "args">): string | undefined {
  if (a.kind !== "update_note" || !a.args || typeof a.args !== "object") return undefined;
  const s = (a.args as { note_summary?: unknown }).note_summary;
  return typeof s === "string" && s.trim() ? s.trim() : undefined;
}
export const actionChain = (p: Pick<Proposal, "actions">): string => p.actions.map(a => ACTION_LABEL[a.kind] ?? a.kind).join(" → ");

/** Host step result of an unsubscribe with no link anywhere when the same proposal archives the email (not a failure). */
export const ARCHIVED_ONLY = "No unsubscribe link \u2014 archived only";

/** Past tense of a step that ran, for the outcome line ("Unsubscribed · Archived"). Unknown kinds fall back to the action label. */
const DONE_LABEL: Record<string, string> = {
  archive: "Archived", delete: "Moved to Trash", unsubscribe: "Unsubscribed", label: "Labelled", draft_reply: "Draft saved", create_task: "Task added", update_note: "Note updated",
  send: "Sent", forward: "Forwarded", notify: "Notified you", log: "Logged", read_thread: "Read the thread", match_issue: "Matched to an issue", snooze: "Snoozed", feed: "Posted to the Feed", use_skill: "Skill ran",
};
const stepName = (kind: string): string => ACTION_LABEL[kind] ?? kind;

/**
 * What each step of a finished proposal did, in step order, in plain words: "Unsubscribed · Archived" when everything ran,
 * "Archived · Unsubscribe failed: <exact reason>" when only part of it did. Steps that did not run read "<Step> not run"
 * (skipped) or "<Step> needs you" (unsupported). Empty when the host reported no result for any step.
 */
export function outcomeSummary(p: Pick<Proposal, "actions" | "results">, now?: number): string {
  const parts: string[] = [], notes: string[] = [], problems: string[] = [];
  for (const a of p.actions) {
    const r = p.results.find(x => x.step_id === a.step_id);
    if (!r) continue;
    if (r.state === "executed") parts.push(DONE_LABEL[a.kind] ?? stepName(a.kind));
    else if (r.state === "failed" || r.state === "uncertain") problems.push(`${stepName(a.kind)} ${r.state === "uncertain" ? "may not have finished" : "failed"}${r.error ? `: ${r.error}` : ""}`);
    else if (unsubscribeNote(r, now)) notes.push(unsubscribeNote(r, now)!.text); // soft outcome (archived, unsubscribe did not work): a calm remark after what ran, never a problem
    else if (r.state === "skipped" && r.error === ARCHIVED_ONLY) parts.push(ARCHIVED_ONLY); // no unsubscribe route: said once, in place of the step's own line
    else if (r.state === "skipped") problems.push(`${stepName(a.kind)} not run${r.error ? `: ${r.error}` : ""}`);
    else if (r.state === "unsupported") problems.push(`${stepName(a.kind)} needs you${r.error ? `: ${r.error}` : ""}`);
  }
  return [...parts, ...notes, ...problems].join(" · ");
}

/** Host error text of every failed step, in step order. */
export const stepErrors = (p: Pick<Proposal, "results">): string[] => p.results.filter(r => r.error && !unsubscribeNote(r)).map(r => r.error!);

/** Why Undo is not offered: unsubscribe (or any irreversible step) cannot be reversed. Undefined when Undo is allowed. */
export const undoBlocker = (p: Pick<Proposal, "undoable" | "actions">): string | undefined =>
  p.undoable === false ? (p.actions.some(a => a.kind === "unsubscribe") ? "Unsubscribe can't be undone" : "These steps can't be undone") : undefined;

/** Tomorrow 9:00 AM in the user's local time, as epoch ms. */
export function snoozeUntil(now: number): number {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

export const isStaleError = (message: string): boolean => /changed/i.test(message);
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));

export const STALE_BANNER = "The rule changed after this was proposed. Review the bucket.";

/** One line per action for list rows: "Send reply · Gmail · you@x → a@b". */
export const actionSummaries = (p: Pick<Proposal, "actions">): string[] => p.actions.map(a => `${a.tool ?? a.kind} · ${a.account ?? "no account"} → ${a.destination ?? "no destination"}`);

/** Item id prefix of the virtual item a note-write proposal hangs on (`note:<note id>`, host: scout_auto.rs NOTE_ANCHOR). It has no inbox row. */
export const NOTE_ANCHOR = "note:";
/** A Baby monitor proposal to rewrite a note: its item is the virtual `note:<id>`, its only meaningful step an `update_note`. */
export const isNoteProposal = (p: Pick<Proposal, "item_id" | "actions">): boolean => p.item_id.startsWith(NOTE_ANCHOR) && p.actions.some(a => a.kind === "update_note");
export const noteIdOfProposal = (p: Pick<Proposal, "item_id">): string => p.item_id.slice(NOTE_ANCHOR.length);
/** The proposed markdown, one-line summary and step of a note proposal's `update_note` action (display args). */
export function noteProposalContent(p: Pick<Proposal, "actions">): { stepId?: string; markdown?: string; summary?: string } {
  const a = p.actions.find(x => x.kind === "update_note");
  const args = a?.args && typeof a.args === "object" ? (a.args as { note_markdown?: unknown; note_summary?: unknown }) : undefined;
  return { stepId: a?.step_id, markdown: typeof args?.note_markdown === "string" ? args.note_markdown : undefined, summary: noteSummary(a ?? { kind: "", args: null }) };
}

/** Proposals that no inflow group shows: the inbox has no such item, or it is not (any more) a card in the check. */
export function orphanProposals(proposals: ProposalView[], inboxIds: Set<string>, shownIds: Set<string>): ProposalView[] {
  return proposals.filter(p => !inboxIds.has(p.item_id) || (awaitsOwner(p) && !shownIds.has(p.item_id)));
}
