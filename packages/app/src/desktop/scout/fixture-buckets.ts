import type { Bucket, BucketStep, Condition, RuleLearned, StepKind, Trigger } from "./types";

const DAY = 86_400_000;
/** Mon Nov 16 2026, 08:10 local. Duplicated here so fixture-buckets has no import cycle with fixture.ts. */
export const NOW = new Date(2026, 10, 16, 8, 10).getTime();
const day = (n: number) => NOW - n * DAY;

export const WS = { lc: "ws-lc", rs: "ws-rs", pa: "ws-pa", pe: "ws-pe" } as const;
export const SRC = { gmailLc: "src-gmail-lc", gmailRs: "src-gmail-rs", gmailPe: "src-gmail-personal", gmailPa: "src-gmail-pa", gmailDev: "src-gmail-dev", slackLc: "src-slack-lc", slackRs: "src-slack-rs", meetLc: "src-meet-lc", zoomRs: "src-zoom-rs" } as const;
const ALL_GMAIL = [SRC.gmailLc, SRC.gmailRs, SRC.gmailPe, SRC.gmailPa, SRC.gmailDev];

const step = (id: string, kind: StepKind, label: string, tool?: string, detail?: string, asksIfUnsure?: boolean): BucketStep => ({ id, kind, label, tool, detail, asksIfUnsure });
let cid = 0;
const cond = (field: Condition["field"], op: Condition["op"], value: string): Condition => ({ id: `c${++cid}`, field, op, value });

interface BucketSeed {
  id: string; name: string; code: string; ws: string | null; trigger?: Trigger; sources: string[];
  rules?: Condition[]; match?: "all" | "any"; steps: BucketStep[]; stopIf?: string[]; followThrough?: boolean;
  enabled?: boolean; suggested?: boolean; whenText: string; doText: string; description?: string; skillCheck?: Bucket["skillCheck"];
}
const mk = (priority: number, s: BucketSeed): Bucket => ({
  id: s.id, name: s.name, code: s.code, description: s.description, workspaceId: s.ws, enabled: s.enabled ?? true, priority,
  trigger: s.trigger ?? "new_message", sourceIds: s.sources, conditions: { match: s.match ?? "all", rules: s.rules ?? [] }, skillCheck: s.skillCheck,
  steps: s.steps, stopIf: s.stopIf ?? [], followThrough: s.followThrough ?? false, createdAt: day(30), updatedAt: day(10), suggested: s.suggested,
  whenText: s.whenText, doText: s.doText,
});

const supportEmail: Bucket = {
  ...mk(5, {
    id: "b-support", name: "Support email", code: "SU", ws: WS.lc, sources: [SRC.gmailLc],
    whenText: "a customer emails support asking for help", doText: "label, draft a reply in your voice, file a ticket, archive",
    description: "Customers asking for help with LiveCase. Scout answers from the help docs, files the ticket and archives it.",
    rules: [cond("to", "contains", "livecase"), cond("sender", "doesnt_contain", "@livecase.com"), cond("subject_body", "mentions", "help, can't, cannot, upload, error, how do I, how to, not working, broken, shows 0")],
    skillCheck: { skill: "support-triage", question: "Is a customer asking for help or reporting a problem?" },
    steps: [
      step("s1", "label", "Label as Support", "Gmail", "Adds the Support label so it shows up in LiveCase."),
      step("s2", "read_thread", "Read the thread and the help docs", "Skill", "support-triage reads the whole thread and matches it against known issues."),
      step("s3", "draft_reply", "Draft a reply in your voice", "Skill", "livecase-support writes the answer with step-by-step instructions.", true),
      step("s4", "file_ticket", "File a ticket", "Linear", "Creates LC-nnn in the Support board and links the thread."),
      step("s5", "send", "Send the reply", "Gmail"),
      step("s6", "archive", "Archive the thread", "Gmail"),
    ],
    stopIf: ["the customer mentions a refund or cancellation", "the issue is not in the help docs", "confidence is under 70%"],
  }),
  skill: "livecase-support", createdAt: new Date(2026, 9, 28).getTime(), updatedAt: new Date(2026, 10, 14).getTime(),
  catches: { summary: "Emails from outside LiveCase, sent to the support inbox, where a customer is asking for help.", from: "Anyone outside @livecase.com", to: "support@livecase.example", looksFor: "help, can't, upload, error, how do I", skips: "Newsletters, receipts and anything from your own team" },
  resultsGo: { tickets: "Linear · LC", summary: "Daily summary in the inflow check" },
};

const seedBuckets = (): Bucket[] => { cid = 0; return [
  mk(0, {
    id: "b-client", name: "Client requests", code: "CR", ws: WS.rs, sources: [SRC.slackRs, SRC.gmailRs, SRC.zoomRs],
    rules: [cond("sender", "is_in", "roadmaptax.example, mantletax.example, cbas.example"), cond("source", "contains", "recursive")], match: "any",
    whenText: "a client messages you", doText: "prepare a reply and stop for your OK", followThrough: true,
    stopIf: ["client messages always get your eyes"],
    steps: [step("s1", "read_thread", "Read the message and the client file", "Slack"), step("s2", "draft_reply", "Prepare the reply", "Skill", undefined, true), step("s3", "log", "Log it on the client", "Scout")],
  }),
  mk(1, {
    id: "b-bug", name: "Bug reports", code: "BR", ws: WS.lc, sources: [SRC.gmailLc],
    rules: [cond("subject_body", "mentions", "freezes, crash, bug, login loop, broken, stack trace, regression")],
    whenText: "a customer reports a bug", doText: "find the cause, prepare a fix, stop for your review", followThrough: true, stopIf: ["code changes need your review"],
    steps: [step("s1", "read_thread", "Read the report and reproduce", "Gmail"), step("s2", "match_issue", "Match it to open issues", "Linear"), step("s3", "custom", "Prepare a fix branch", "livecase-app")],
  }),
  mk(2, {
    id: "b-sales", name: "Sales inquiries", code: "SA", ws: WS.lc, sources: [SRC.gmailLc],
    rules: [cond("subject_body", "mentions", "pricing, pilot, quote, demo, trial, sections, license")],
    whenText: "someone asks about pricing or a pilot", doText: "gather context, draft a reply with the pilot sheet, wait for your OK", followThrough: true,
    stopIf: ["quotes over $1,000 need your OK", "new customer"],
    steps: [step("s1", "read_thread", "Read the thread", "Gmail"), step("s2", "add_crm", "Look up the contact in Lucy", "Lucy CRM"), step("s3", "draft_reply", "Draft a reply with the pilot sheet", "Skill", undefined, true), step("s4", "send", "Send and log", "Gmail"), step("s5", "snooze", "Follow up in 3 days if no reply", "Scout")],
  }),
  mk(3, {
    id: "b-cold", name: "Cold outreach", code: "CO", ws: null, sources: ALL_GMAIL,
    rules: [cond("subject_body", "mentions", "partnership, quick call, co-branded, SEO, backlinks, case series, lead generation, circling back")],
    whenText: "a stranger pitches you", doText: "decline politely, mute repeat senders", stopIf: ["low confidence (62%)"],
    steps: [step("s1", "read_thread", "Read the pitch", "Gmail"), step("s2", "draft_reply", "Send a polite decline", "Gmail"), step("s3", "label", "Mute repeat senders", "Gmail")],
  }),
  mk(4, {
    id: "b-news", name: "Newsletters", code: "NL", ws: null, sources: ALL_GMAIL,
    rules: [cond("subject_body", "mentions", "unsubscribe, newsletter, weekly digest, view in browser")],
    whenText: "a newsletter or promo arrives", doText: "unsubscribe if unread 30 days, else archive",
    steps: [step("s1", "read_thread", "Check the sender", "Gmail"), step("s2", "archive", "Archive it", "Gmail")],
  }),
  supportEmail,
  mk(6, {
    id: "b-slack", name: "Slack mentions", code: "SM", ws: null, trigger: "new_message", sources: [SRC.slackLc, SRC.slackRs],
    rules: [cond("subject_body", "mentions", "@denis, denis, can you, thoughts")],
    whenText: "you are mentioned in Slack", doText: "answer what you can, log the rest as tasks",
    steps: [step("s1", "read_thread", "Read the thread", "Slack"), step("s2", "draft_reply", "Reply in thread", "Slack", undefined, true)],
  }),
  mk(7, {
    id: "b-receipts", name: "Receipts & invoices", code: "RI", ws: WS.rs, sources: ALL_GMAIL,
    rules: [cond("subject_body", "mentions", "receipt, invoice, payment received, your order, statement")],
    whenText: "a receipt or invoice arrives", doText: "file it to Drive and log the amount",
    steps: [step("s1", "read_thread", "Read the receipt", "Gmail"), step("s2", "log", "File to Drive and log the amount", "Google Drive")],
  }),
  mk(8, {
    id: "b-cal", name: "Calendar invites", code: "CI", ws: null, trigger: "invite_arrives", sources: ALL_GMAIL,
    whenText: "an invite arrives", doText: "accept if free, decline if it clashes",
    steps: [step("s1", "read_thread", "Check your calendar", "Google Calendar"), step("s2", "notify", "Accept or decline", "Google Calendar")],
  }),
  mk(9, {
    id: "b-meet", name: "Meeting follow-ups", code: "MF", ws: WS.lc, trigger: "call_ends", sources: [SRC.meetLc, SRC.zoomRs],
    whenText: "a call ends", doText: "send the follow-up and make tasks from the action items",
    steps: [step("s1", "read_thread", "Read the notes", "Google Meet"), step("s2", "draft_reply", "Send the follow-up", "Gmail"), step("s3", "log", "Make tasks", "Scout")],
  }),
  mk(10, {
    id: "b-feature", name: "Feature requests", code: "FR", ws: WS.lc, sources: [SRC.gmailLc],
    rules: [cond("subject_body", "mentions", "feature request, would be great if, can you add, wish it could")],
    whenText: "a customer asks for a feature", doText: "log it on the Product board",
    steps: [step("s1", "read_thread", "Read the request", "Gmail"), step("s2", "file_ticket", "Log it on the Product board", "Linear")],
  }),
  mk(11, {
    id: "b-board", name: "Board email", code: "BE", ws: WS.pa, sources: [SRC.gmailPa], enabled: false,
    rules: [cond("from", "is_in", "board@school.example")],
    whenText: "the board emails", doText: "summarize and add the dates to your calendar",
    steps: [step("s1", "read_thread", "Read the email", "Gmail"), step("s2", "notify", "Summarize for you", "Scout")],
  }),
  mk(12, { id: "b-events", name: "Event & summit invites", code: "ES", ws: null, sources: ALL_GMAIL, suggested: true, enabled: false,
    rules: [cond("subject_body", "mentions", "summit, conference, webinar, you're invited")], whenText: "an event invite arrives", doText: "decline unless it matches your topics",
    steps: [step("s1", "read_thread", "Read the invite", "Gmail"), step("s2", "snooze", "Decline or snooze", "Gmail")] }),
  mk(13, { id: "b-demo", name: "Demo bookings", code: "DB", ws: WS.lc, sources: [SRC.gmailLc], suggested: true, enabled: false,
    rules: [cond("subject_body", "mentions", "book a demo, schedule a demo, demo request")], whenText: "someone asks for a demo", doText: "send the booking link and add them to Lucy",
    steps: [step("s1", "draft_reply", "Send the booking link", "Gmail"), step("s2", "add_crm", "Add to Lucy CRM", "Lucy CRM")] }),
  mk(14, { id: "b-github", name: "GitHub notices", code: "GH", ws: WS.lc, sources: [SRC.gmailDev], suggested: true, enabled: false,
    rules: [cond("sender", "contains", "notifications@github.com")], whenText: "GitHub notifies you", doText: "archive CI noise, keep review requests",
    steps: [step("s1", "label", "Label by repo", "Gmail"), step("s2", "archive", "Archive CI noise", "Gmail")] }),
]; };

/**
 * A bucket belongs to exactly one inbox: a seed that listed several inboxes keeps its FIRST inbox (a not-yet-accepted suggested seed has no inbox yet: `[]`).
 * The fixture items it owns from other inboxes move to that inbox (`fixtureInboxFor`), so the sample data keeps its design numbers.
 */
export const fixtureBuckets = (): Bucket[] => seedBuckets().map(b => (b.sourceIds.length <= 1 ? b : { ...b, sourceIds: b.suggested ? [] : b.sourceIds.slice(0, 1) }));
/** The inbox a fixture item owned by `ownerBucketId` belongs to: its bucket's one inbox, else its own. */
export function fixtureInboxFor(ownerBucketId: string | undefined, sourceId: string): string {
  const inbox = ownerBucketId ? fixtureBuckets().find(b => b.id === ownerBucketId)?.sourceIds[0] : undefined;
  return inbox ?? sourceId;
}

export const fixtureRulesLearned = (): RuleLearned[] => [
  { id: "rl-1", bucketId: "b-support", whenText: "the customer's message is an out-of-office reply", thenText: "skip it, don't draft", learnedFrom: "You edited a draft on Nov 14", createdAt: new Date(2026, 10, 14, 9, 20).getTime(), undone: false },
  { id: "rl-2", bucketId: "b-support", whenText: "the issue is a PDF upload failure", thenText: "mention the 25 MB limit and the compress tip first", learnedFrom: "You edited a draft on Nov 12", createdAt: new Date(2026, 10, 12, 14, 5).getTime(), undone: false },
  { id: "rl-3", bucketId: "b-support", whenText: "the sender is an author asking about views", thenText: "link the analytics help page", learnedFrom: "You edited a draft on Nov 9", createdAt: new Date(2026, 10, 9, 10, 45).getTime(), undone: false },
];
