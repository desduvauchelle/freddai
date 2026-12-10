import type { Item, Source, Workspace } from "../types";

export interface HeaderField { label: string; value: string }
export interface HeaderAction { id: string; label: string; primary?: boolean }
export interface HeaderLines { line2: HeaderField[]; actions: HeaderAction[] }

const MIN = 60_000;
const dayTime = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const shortDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const timeOnly = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const dateOnly = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" });

/** "just now", "12m ago", "3h ago", then a local date and time. Uses the user's local time zone. */
export function whenText(ts: number, now: number): string {
  const diff = now - ts;
  if (diff >= 0 && diff < MIN) return "just now";
  if (diff >= 0 && diff < 60 * MIN) return `${Math.floor(diff / MIN)}m ago`;
  if (diff >= 0 && diff < 24 * 60 * MIN) return `${Math.floor(diff / (60 * MIN))}h ago`;
  return shortDay.format(ts);
}
export function dateTimeText(ts: number): string { return dayTime.format(ts); }
export function rangeText(start: number, end: number): string {
  const sameDay = new Date(start).toDateString() === new Date(end).toDateString();
  return sameDay ? `${dateOnly.format(start)}, ${timeOnly.format(start)} to ${timeOnly.format(end)}` : `${dayTime.format(start)} to ${dayTime.format(end)}`;
}
export function lengthText(start: number, end: number): string {
  const m = Math.max(0, Math.round((end - start) / MIN));
  return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`;
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const STATUS: Record<Item["status"], string> = { new: "New", handled: "Handled", waiting: "Waiting", to_check: "To check", needs_review: "Needs review", done: "Done", ignored: "Ignored", snoozed: "Snoozed" };
const push = (list: HeaderField[], label: string, value: string | undefined | false | null) => { if (value) list.push({ label, value }); };

/** Line 2 (essentials) and line 3 (main actions) of the item thread header, per item type. */
export function headerLines(item: Item, source: Source | undefined, workspace: Workspace | undefined, now: number): HeaderLines {
  const f: HeaderField[] = [];
  const d = item.data;
  switch (item.type) {
    case "email": {
      const e = d.kind === "email" ? d : undefined;
      push(f, "From", item.from?.name);
      push(f, "To account", e?.account ?? source?.account);
      push(f, "Cc", e?.cc?.join(", "));
      push(f, "Time", whenText(item.receivedAt, now));
      if (e) push(f, "Thread", plural(e.thread.length, "message"));
      const att = e ? e.thread.reduce((n, m) => n + (m.attachments?.length ?? 0), 0) : 0;
      push(f, "Attachments", att > 0 && plural(att, "attachment"));
      return { line2: f, actions: [{ id: "reply", label: "Reply", primary: true }, { id: "open_external", label: "Open in Gmail" }, { id: "archive", label: "Archive" }] };
    }
    case "email_draft": {
      const dr = item.draft;
      push(f, "From", dr?.from ?? source?.account);
      push(f, "To", dr?.to.join(", "));
      push(f, "Cc", dr?.cc?.join(", "));
      push(f, "Status", dr?.status === "waiting" || !dr ? "Waits for your OK" : dr.status[0]!.toUpperCase() + dr.status.slice(1));
      return { line2: f, actions: [{ id: "approve_send", label: "Approve & send", primary: true }, { id: "edit_draft", label: "Edit draft" }, { id: "discard", label: "Discard" }] };
    }
    case "slack": {
      const s = d.kind === "slack" ? d : undefined;
      push(f, "Where", s && `${s.workspace} · ${s.channel}`);
      push(f, "From", s?.sender.name ?? item.from?.name);
      push(f, "Time", whenText(s?.at ?? item.receivedAt, now));
      if (s) push(f, "Thread", plural(s.replies.length, "reply", "replies"));
      return { line2: f, actions: [{ id: "reply", label: "Reply in thread", primary: true }, { id: "open_external", label: "Open in Slack" }] };
    }
    case "event": {
      const e = d.kind === "event" ? d : undefined;
      if (e) {
        push(f, "When", rangeText(e.start, e.end));
        push(f, "Link", e.link && (e.linkKind === "zoom" ? "Zoom" : "Google Meet"));
        const count = (r: string) => e.attendees.filter(a => a.rsvp === r).length;
        const parts = [count("yes") && `${count("yes")} yes`, count("no") && `${count("no")} no`, count("maybe") && `${count("maybe")} maybe`].filter(Boolean);
        push(f, "Attendees", `${e.attendees.length}${parts.length ? ` (${parts.join(", ")})` : ""}`);
        push(f, "Organizer", e.organizer?.name);
      }
      const actions: HeaderAction[] = [];
      if (e?.link) actions.push({ id: "join", label: "Join", primary: true });
      actions.push({ id: "accept", label: "Accept", primary: !e?.link }, { id: "decline", label: "Decline" }, { id: "booking_link", label: "Send booking link" });
      return { line2: f, actions };
    }
    case "meeting": {
      const m = d.kind === "meeting" ? d : undefined;
      if (m) {
        push(f, "Date", dateTimeText(m.start));
        push(f, "Length", lengthText(m.start, m.end));
        push(f, "Attendees", m.attendees.map(a => a.name).join(", "));
        push(f, "Account", m.account);
        push(f, "Notes", [m.notesUrl && "notes", m.recordingUrl && "recording"].filter(Boolean).join(" + "));
      }
      return { line2: f, actions: [{ id: "open_notes", label: "Open notes", primary: true }, { id: "send_followup", label: "Send follow-up" }, { id: "make_tasks", label: "Make tasks" }] };
    }
    case "todo": {
      const t = d.kind === "todo" ? d : undefined;
      push(f, "Due", t?.due ? dateTimeText(t.due) : "No due date");
      push(f, "From", t?.origin);
      push(f, "Status", t?.done ? "Done" : STATUS[item.status]);
      return { line2: f, actions: [{ id: "mark_done", label: "Mark done", primary: true }, { id: "snooze", label: "Snooze" }, { id: "delegate", label: "Delegate to agent" }] };
    }
    case "code": {
      const c = d.kind === "code" ? d : undefined;
      if (c) {
        push(f, "Repo", c.branch ? `${c.repo} · ${c.branch}` : c.repo);
        push(f, "PR", c.pr && `#${c.pr.number} · checks ${c.pr.checks}`);
        push(f, "Ticket", c.ticket);
        push(f, "Customers", c.customersAffected != null && `${c.customersAffected} affected`);
      }
      return { line2: f, actions: [{ id: "review_pr", label: "Review PR", primary: true }, { id: "open_external", label: "Open in GitHub" }] };
    }
    case "note": {
      const n = d.kind === "note" ? d : undefined;
      if (n) { push(f, "Edited", whenText(n.editedAt, now)); push(f, "From", n.origin); push(f, "Length", n.length); }
      return { line2: f, actions: [{ id: "make_tasks", label: "Turn into tasks", primary: true }] };
    }
    case "contact": {
      const c = d.kind === "contact" ? d : undefined;
      push(f, "Company", c?.company);
      push(f, "Email", c?.email);
      push(f, "CRM stage", c?.crmStage);
      return { line2: f, actions: [{ id: "open_external", label: "Open in Lucy", primary: true }] };
    }
    case "notification": {
      const n = d.kind === "notification" ? d : undefined;
      push(f, "App", n?.app);
      push(f, "Time", whenText(item.receivedAt, now));
      push(f, "Link", n?.url);
      return { line2: f, actions: [{ id: "open_external", label: "Open", primary: true }, { id: "dismiss", label: "Dismiss" }] };
    }
  }
}

/** Compact one-line context for an email under the subject: receiving account, agent, and the message count when the thread has more than one. From and time are already in the message card. */
export function emailMeta(item: Item, source: Source | undefined, agentLabel?: string): string[] {
  const e = item.data.kind === "email" ? item.data : undefined;
  const out: string[] = [];
  const account = e?.account ?? source?.account;
  if (account) out.push(account);
  if (agentLabel) out.push(agentLabel);
  if (e && e.thread.length > 1) out.push(plural(e.thread.length, "message"));
  return out;
}
