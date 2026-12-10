import type { Item, ItemData, ScoutState } from "../types";
import type { Proposal } from "../auto-api";

/** Fixed clock for tests and screenshots: Mon Nov 16 2026, 09:00 local. */
export const TEST_NOW = new Date(2026, 10, 16, 9, 0, 0).getTime();
const ago = (min: number) => TEST_NOW - min * 60_000;
const at = (h: number, m = 0) => new Date(2026, 10, 16, h, m, 0).getTime();

const emailData = (account: string): ItemData => ({ kind: "email", account, thread: [] });
const base = { followThrough: false, pinned: false, workspaceId: "lc", lane: "focus" as const };

export const testItems: Item[] = [
  { ...base, id: "i1", sourceId: "s-gmail-lc", type: "email", title: "Steven Hyde wants pilot pricing", status: "to_check", receivedAt: ago(110), isNew: true,
    suggestion: { text: "Can draft a reply", confidence: 0.86 }, data: emailData("luc@livecase.example") },
  { ...base, id: "i2", sourceId: "s-slack-lc", type: "slack", title: "Mantle Tax wants the site copy changed", status: "new", receivedAt: ago(35), isNew: true, data: { kind: "slack", workspace: "LiveCase", channel: "#sales", sender: { name: "Mara" }, at: ago(35), text: "", replies: [] } },
  { ...base, id: "i3", sourceId: "s-gmail-lc", type: "email", title: "Invoice question from CBAS", status: "waiting", receivedAt: ago(60 * 20), lane: "backlog", data: emailData("luc@livecase.example") },
  { ...base, id: "i4", sourceId: "s-github", type: "code", title: "Upload fails on large PDFs", status: "handled", receivedAt: ago(90),
    run: { bucketId: "b1", status: "running", startedAt: ago(20), steps: [] }, data: { kind: "code", repo: "livecase-app" } },
  { ...base, id: "i5", sourceId: "s-github", type: "code", title: "Logged 3 login issues", status: "handled", receivedAt: ago(200), isNew: true, run: { bucketId: "b1", status: "running", startedAt: ago(2), steps: [] },
    autoRun: { text: "Auto-ran: logged 3 issues", confidence: 0.95, undoable: true }, data: { kind: "code", repo: "livecase-app" } },
  { ...base, id: "i6", sourceId: "s-cal", type: "event", title: "Weekly sync with Recursive", workspaceId: "rs", status: "needs_review", receivedAt: ago(300),
    data: { kind: "event", start: at(11), end: at(11, 30), attendees: [] } },
  { ...base, id: "i7", sourceId: "s-cal", type: "todo", title: "Renew the domain", workspaceId: "rs", status: "handled", receivedAt: ago(60 * 30), lane: "backlog",
    data: { kind: "todo", origin: "voice note", done: false } },
  { ...base, id: "i8", sourceId: "s-gmail-lc", type: "email", title: "Quarterly review notes", status: "handled", receivedAt: ago(60 * 50), lane: "backlog", data: emailData("luc@livecase.example") },
  { ...base, id: "i9", sourceId: "s-gmail-pa", type: "email", title: "School newsletter, term dates", workspaceId: "pa", status: "to_check", receivedAt: ago(500), data: emailData("luc@livecase.example") },
];

/** Real failing case: the bucket run froze, the Rust failure branch set needs_review and pushed a "could not finish" timeline entry. Not in `testItems` so the counts above stay as they are. */
export const failedItem: Item = {
  ...base, id: "i-failed", sourceId: "s-gmail-lc", type: "email", title: "Tucky LinkedIn post", status: "needs_review", receivedAt: ago(45), proposalId: "c8a0643946b0e8d7", data: emailData("luc@livecase.example"),
  timeline: [{ at: 1796011753786, label: "Tucky LinkedIn post could not finish", detail: "Use a skill: Claude Code froze: no output for 1200 minutes, no CPU activity. Freddai terminated it. Diagnostics: /Users/x/logs/claude-freeze-61666-1796011750.txt. Resend your message to continue." }],
};
export const failedProposal = { id: "c8a0643946b0e8d7", item_id: "i-failed", state: "failed", stop_reason: null, results: [{ step_id: "s-1", claim_id: null, state: "failed", error: "Claude Code froze: no output for 1200 minutes, no CPU activity. Freddai terminated it. Diagnostics: /Users/x/logs/claude-freeze-61666-1796011750.txt. Resend your message to continue." }, { step_id: "s-2", claim_id: null, state: "skipped" }] } as unknown as Proposal;

export function makeTestState(over: { sample?: boolean; finished?: boolean } = {}): ScoutState {
  const items = over.finished ? testItems.map(i => i.status === "to_check" || i.status === "new" ? { ...i, status: "handled" as const } : i) : [...testItems];
  return {
    sample: over.sample ?? false,
    items: {
      version: 3, generated: TEST_NOW, lastSyncedAt: ago(4),
      sources: [
        { id: "s-gmail-lc", kind: "gmail", account: "luc@livecase.example", label: "Gmail · LiveCase", workspaceId: "lc", syncState: "live", paused: false, lastSyncedAt: ago(4) },
        { id: "s-slack-lc", kind: "slack", account: "livecase.slack.com", label: "Slack · LiveCase", workspaceId: "lc", syncState: "live", paused: false, lastSyncedAt: ago(4) },
        { id: "s-github", kind: "github", account: "livecase", label: "GitHub · livecase", workspaceId: "lc", syncState: "live", paused: false, lastSyncedAt: ago(6) },
        { id: "s-cal", kind: "calendar", account: "denis@recursive.example", label: "Calendar · Recursive", workspaceId: "rs", syncState: "live", paused: false, lastSyncedAt: ago(12) },
        { id: "s-gmail-pa", kind: "gmail", account: "pa@school.example", label: "Gmail · Parent Association", nickname: "PA - Board", workspaceId: "pa", syncState: "live", paused: false, lastSyncedAt: ago(8) },
        { id: "s-zoom", kind: "zoom", account: "denis@recursive.example", label: "Zoom · Recursive", workspaceId: "rs", syncState: "paused", paused: true, added: true },
      ],
      workspaces: [
        { id: "lc", name: "LiveCase", color: "#3b82f6", order: 0, collapsed: false },
        { id: "rs", name: "Recursive Solutions", color: "#f59e0b", order: 1, collapsed: false },
        { id: "pa", name: "Parent Association", color: "#22a06b", order: 2, collapsed: true },
      ],
      items,
    },
    buckets: {
      version: 2, rulesLearned: [],
      buckets: [
        { id: "b1", name: "Support email", code: "SU", workspaceId: "lc", enabled: true, priority: 1, trigger: "new_message", sourceIds: ["s-gmail-lc", "s-gmail-pa"], conditions: { match: "all", rules: [] }, steps: [], stopIf: [], followThrough: false, createdAt: ago(9999), updatedAt: ago(999) },
        { id: "b2", name: "Newsletters", code: "NL", workspaceId: null, enabled: true, priority: 2, trigger: "new_message", sourceIds: ["s-gmail-lc", "s-slack-lc", "s-github", "s-cal", "s-gmail-pa", "s-zoom"], conditions: { match: "any", rules: [] }, steps: [], stopIf: [], followThrough: false, createdAt: ago(9999), updatedAt: ago(999) },
        { id: "b3", name: "Demo bookings", code: "DB", workspaceId: "lc", enabled: false, priority: 3, trigger: "invite_arrives", sourceIds: [], conditions: { match: "all", rules: [] }, steps: [], stopIf: [], followThrough: false, createdAt: ago(9999), updatedAt: ago(999), suggested: true },
      ],
    },
    checks: {
      version: 1,
      checks: [
        over.finished
          ? { id: "chk1", startedAt: at(8, 5), finishedAt: at(8, 16), since: at(0, 40), counts: { in: 142, sorted: 142, handled: 133, waiting: 0, toCheck: 9, workspaces: 3, buckets: 3, sources: 5 }, decisions: Array.from({ length: 9 }, (_, n) => ({ itemId: `x${n}`, action: "approve" as const, at: at(8, 10) })), rulesLearned: ["a", "b"], nextCheckAt: at(11) }
          : { id: "chk0", startedAt: at(8, 50), since: at(0, 40), counts: { in: 142, sorted: 142, handled: 118, waiting: 15, toCheck: 9, workspaces: 3, buckets: 3, sources: 5 }, decisions: [], rulesLearned: [] },
      ],
    },
  };
}
