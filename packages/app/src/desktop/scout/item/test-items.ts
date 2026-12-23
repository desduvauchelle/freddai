import type { Bucket, Item, ItemType, Source, Workspace } from "../types";

/** Local test and fixture data for the item thread panel: one realistic item per type. */
export const NOW = new Date(2026, 10, 16, 9, 30).getTime();
const h = (hours: number) => NOW - hours * 3_600_000;
const at = (day: number, hour: number, min = 0) => new Date(2026, 10, day, hour, min).getTime();

export const workspace: Workspace = { id: "ws-livecase", name: "LiveCase", color: "#f97316", order: 0, collapsed: false };
export const source: Source = { id: "src-gmail-lc", kind: "gmail", account: "owner@livecase.example", label: "Gmail · LiveCase", workspaceId: "ws-livecase", syncState: "live", paused: false };

export const bucket: Bucket = {
  id: "b-sales", name: "Sales inquiry", code: "SI", workspaceId: "ws-livecase", enabled: true, priority: 1, trigger: "new_message", sourceIds: ["src-gmail-lc"],
  conditions: { match: "all", rules: [] }, followThrough: true, createdAt: at(1, 9), updatedAt: at(10, 9),
  whenText: "someone asks about pricing or a pilot", doText: "read the thread, check Lucy, draft a reply with the price sheet",
  stopIf: ["a quote is over $1,000", "the sender is not in Lucy"],
  steps: [
    { id: "s1", kind: "read_thread", label: "Read the thread", tool: "Gmail" },
    { id: "s2", kind: "add_crm", label: "Look up the sender in Lucy", tool: "Lucy CRM" },
    { id: "s3", kind: "draft_reply", label: "Draft a reply", tool: "Skill · sales-reply", asksIfUnsure: true },
    { id: "s4", kind: "send", label: "Send after your OK", tool: "Gmail" },
  ],
};

const steven = { name: "Steven Hyde", email: "steven@hydeparent.org", company: "Hyde Parent Association" };
const denis = { name: "Denis Duvauchelle", email: "owner@livecase.example" };

function base(id: string, type: ItemType, title: string, data: Item["data"], extra: Partial<Item> = {}): Item {
  return { id, sourceId: source.id, type, title, workspaceId: workspace.id, status: "needs_review", lane: "focus", receivedAt: h(2), followThrough: false, pinned: false, data, ...extra };
}

export const emailItem: Item = base("it-email", "email", "Steven Hyde wants pilot pricing", {
  kind: "email", account: "owner@livecase.example", cc: ["billing@hydeparent.org"], openUrl: "https://mail.google.com/",
  thread: [
    { id: "m1", from: steven, to: ["owner@livecase.example"], at: at(14, 7, 12), body: "Hi Denis, we met at the Parent Association conference. We would like to pilot LiveCase with two classrooms this spring. Can you send pricing for a 3 month pilot?" },
    { id: "m2", from: denis, to: ["steven@hydeparent.org"], at: at(14, 16, 40), body: "Hi Steven, great to hear. Could you tell me how many staff would use it?" },
    { id: "m3", from: steven, to: ["owner@livecase.example"], cc: ["billing@hydeparent.org"], at: at(16, 7, 12), body: "About 14 staff across the two classrooms. Our finance lead is copied. Please send the price sheet.", attachments: [{ name: "staff-list.xlsx", size: "24 KB" }] },
  ],
}, {
  from: steven, ownerBucketId: bucket.id, followThrough: true, receivedAt: at(16, 7, 12), confidence: 0.88, stoppedFor: "a quote over $1,000 needs your OK",
  myCall: { kind: "approve_send", label: "Approve & send", summary: "Send the pilot pricing reply with the price sheet attached." },
  context: [{ source: "Lucy", text: "Steven Hyde is a Lead, stage Demo booked." }, { source: "Meeting notes", text: "Nov 3 call: interested in classroom pilots." }, { source: "Price sheet", text: "14 seats, 3 months: $1,260." }],
  readFrom: ["Gmail · LiveCase", "Lucy", "Price sheet"],
  reasoning: { considered: ["Considered replying with the standard price sheet", "Considered asking for a call first"], chose: "Chose the price sheet reply because he asked for pricing twice.", confidence: 0.88, note: "Paused only because a quote over $1,000 needs your OK." },
  run: { bucketId: bucket.id, status: "paused", startedAt: at(16, 7, 14), after: "send, log in Lucy, follow up Nov 20 if no reply", steps: [
    { order: 1, label: "Read the thread", tool: "Gmail · LiveCase", status: "done", at: at(16, 7, 14) },
    { order: 2, label: "Looked up Steven in Lucy", tool: "Lucy CRM", status: "done", at: at(16, 7, 15) },
    { order: 3, label: "Drafted a reply", tool: "Skill · sales-reply", status: "done", at: at(16, 7, 16) },
    { order: 4, label: "Paused: a quote over $1,000 needs your OK", status: "paused", at: at(16, 7, 16) },
    { order: 5, label: "Send the reply", tool: "Gmail", status: "pending" },
  ] },
  draft: { channel: "email", from: "owner@livecase.example", to: ["steven@hydeparent.org"], cc: ["billing@hydeparent.org"], subject: "Re: Pilot pricing", body: "Hi Steven,\n\nThanks for the staff count. A 3 month pilot for 14 seats is $1,260. The price sheet is attached.\n\nBest,\nDenis", attachments: [{ name: "LiveCase-price-sheet.pdf", size: "88 KB" }], status: "waiting" },
});

export const draftItem: Item = base("it-draft", "email_draft", "Reply to Steven: pilot pricing", { kind: "email", account: "owner@livecase.example", thread: [] }, { draft: emailItem.draft });
export const slackItem: Item = base("it-slack", "slack", "Question about the export format", {
  kind: "slack", workspace: "Recursive Solutions", channel: "#support", at: h(3), sender: { name: "Maya Chen" }, text: "Does the CSV export include time zones now?",
  replies: [{ id: "r1", from: { name: "Luc" }, at: h(2.5), body: "Not yet, it is on the list." }],
}, { from: { name: "Maya Chen" } });
export const eventItem: Item = base("it-event", "event", "Pilot kickoff with Hyde Parent Association", {
  kind: "event", start: at(18, 14), end: at(18, 14, 45), link: "https://meet.google.com/abc-defg-hij", linkKind: "meet", organizer: denis,
  attendees: [{ name: "Steven Hyde", email: "steven@hydeparent.org", rsvp: "yes" }, { name: "Priya Nair", rsvp: "maybe" }, { name: "Luc", rsvp: "none" }],
  description: "Walk through the classroom pilot setup and agree on a start date.", agenda: ["Introductions", "Pilot scope", "Start date"], conflicts: ["Overlaps with Weekly sync 14:30"],
}, { status: "new", receivedAt: h(20) });
export const meetingItem: Item = base("it-meeting", "meeting", "Weekly sync", {
  kind: "meeting", start: at(16, 8), end: at(16, 8, 45), attendees: [{ name: "Luc" }, { name: "Priya Nair" }], account: "Google Meet · LiveCase",
  summary: "Agreed to ship the export fix this week.", actionItems: ["Luc: ship the timezone fix", "Priya: reply to Hyde"], transcript: "Luc: Let us start with the export bug...", notesUrl: "https://example.com/notes",
});
export const todoItem: Item = base("it-todo", "todo", "Send the Q4 invoice summary", { kind: "todo", due: at(18, 17), origin: "voice note", done: false, description: "Summarise Q4 invoices for the accountant.", checklist: [{ text: "Export invoices", done: true }, { text: "Write summary", done: false }] });
export const codeItem: Item = base("it-code", "code", "Exported CSV shows wrong timezone", {
  kind: "code", repo: "livecase/app", branch: "fix/csv-tz", ticket: "LC-412", customersAffected: 6, pr: { number: 318, url: "https://github.com/livecase/app/pull/318", checks: "passing" },
  report: "Pacific-time accounts see UTC timestamps in the CSV.", reproSteps: ["Open a Pacific-time account", "Export cases as CSV", "Compare the timestamps"], diffSummary: "2 files changed: export.ts converts to the account time zone.",
});
export const noteItem: Item = base("it-note", "note", "Idea: weekly digest", { kind: "note", editedAt: h(5), origin: "voice note", length: "2 min", body: "Send customers a weekly digest of their open cases." });
export const contactItem: Item = base("it-contact", "contact", "Priya Nair", { kind: "contact", company: "Nair Legal", email: "priya@nairlegal.com", crmStage: "Qualified" });
export const notificationItem: Item = base("it-notif", "notification", "CI failed on main", { kind: "notification", app: "GitHub", url: "https://github.com/livecase/app/actions", body: "Run #4521 failed in 2 jobs." });

/** Real failing case from the user's data: a failed bucket run left the item in needs_review with only a timeline entry as the reason. */
export const failedItem: Item = base("it-failed", "email", "Tucky LinkedIn post", { kind: "email", account: "owner@livecase.example", thread: [] }, {
  proposalId: "c8a0643946b0e8d7",
  timeline: [{ at: 1796011753786, label: "Tucky LinkedIn post could not finish", detail: "Use a skill: Claude Code froze: no output for 1200 minutes, no CPU activity. Freddai terminated it. Diagnostics: /Users/x/logs/claude-freeze-61666-1796011750.txt. Resend your message to continue." }],
});

export const testItems: Record<ItemType, Item> = {
  email: emailItem, email_draft: draftItem, slack: slackItem, event: eventItem, meeting: meetingItem, todo: todoItem, code: codeItem, note: noteItem, contact: contactItem, notification: notificationItem,
};
