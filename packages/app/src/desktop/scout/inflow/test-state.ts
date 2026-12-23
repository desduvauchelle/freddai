import type { Bucket, InflowCheck, Item, ScoutState, Source } from "../types";

/** Local fixture for inflow tests and the screenshot harness. Mon Nov 16, 2026, 8:10 AM. */
export const NOW = new Date(2026, 10, 16, 8, 10).getTime();
const at = (h: number, m: number, day = 16) => new Date(2026, 10, day, h, m).getTime();

const sources: Source[] = [
  { id: "s-gmail-lc", kind: "gmail", account: "you@livecase.example", label: "Gmail · LiveCase", syncState: "live", paused: false, lastSyncedAt: NOW - 2 * 60000 },
  { id: "s-gmail-pa", kind: "gmail", account: "you@pa.example", label: "Gmail · Parent Association", syncState: "live", paused: false },
  { id: "s-slack", kind: "slack", account: "livecase", label: "Slack · LiveCase", syncState: "live", paused: false },
  { id: "s-github", kind: "github", account: "livecase", label: "GitHub · livecase", syncState: "live", paused: false },
];

/** Strict source scope: a bucket belongs to exactly one inbox (Gmail · LiveCase) and owns mail only from it, so every bucketed fixture item is from that inbox. */
const bucket = (id: string, name: string, code: string, priority: number, extra: Partial<Bucket> = {}): Bucket => ({
  id, name, code, workspaceId: null, enabled: true, priority, trigger: "new_message", sourceIds: ["s-gmail-lc"], conditions: { match: "all", rules: [] },
  steps: [], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, ...extra,
});

const buckets: Bucket[] = [
  bucket("b-news", "Newsletters", "NL", 1, { whenText: "newsletter or promo", doText: "unsubscribe if unread 30 days, else archive" }),
  bucket("b-bug", "Bug reports", "BR", 2),
  bucket("b-client", "Client requests", "CR", 3, { whenText: "a client asks for something", doText: "draft a reply and wait for your OK" }),
];

let order = 0;
const item = (id: string, over: Partial<Item>): Item => ({
  id, sourceId: "s-gmail-lc", type: "email", title: id, workspaceId: "w-lc", status: "handled", lane: "focus",
  receivedAt: at(7, 0) + order++ * 60000, followThrough: false, pinned: false,
  data: { kind: "notification", app: "x" }, ...over,
  // A bucket belongs to one inbox, so mail it owns is from that inbox.
  ...(over.ownerBucketId ? { sourceId: "s-gmail-lc" } : {}),
});
const steps = (labels: string[], tool: string) => labels.map((label, i) => ({ order: i + 1, label, tool, status: "done" as const, at: at(7, 30 + i) }));

const items: Item[] = [
  item("c1", { title: "Steven Hyde wants pilot pricing", status: "to_check", ownerBucketId: "b-client", stoppedFor: "a quote over $1,000 needs your OK", followThrough: true,
    myCall: { kind: "approve_send", label: "Approve & send", summary: "Send the pilot quote and log it in the CRM." } }),
  item("c2", { title: "Mantle Tax wants the site copy changed", status: "to_check", ownerBucketId: "b-client", workspaceId: "w-pa",
    myCall: { kind: "send_link", label: "Send link", summary: "Send the copy editor link." } }),
  item("g1", { title: "Upload fails on large PDFs", status: "to_check", ownerBucketId: "b-bug", type: "code", sourceId: "s-github",
    stoppedFor: "low confidence (62%)", myCall: { kind: "review_fix", label: "Review fix", summary: "A fix is ready in livecase-app. Review the diff." } }),
  item("g2", { title: "Login loop on Safari", status: "to_check", ownerBucketId: "b-bug",
    myCall: { kind: "review_fix", label: "Review fix", summary: "Patch ready for review." } }),
  item("h1", { ownerBucketId: "b-news", title: "Weekly digest from Acme", run: { bucketId: "b-news", status: "done", startedAt: 0, outcome: "Archived", steps: steps(["Read the message", "Matched newsletter rule", "Archived it"], "Gmail") } }),
  item("h2", { ownerBucketId: "b-news", title: "50% off promo", run: { bucketId: "b-news", status: "done", startedAt: 0, outcome: "Unsubscribed", steps: steps(["Read the message", "Unsubscribed"], "Gmail") } }),
  item("h3", { ownerBucketId: "b-client", title: "How do I upload a file?", workspaceId: "w-pa", followThrough: false,
    draft: { channel: "email", from: "you", to: ["a@b.c"], body: "Here are the steps", status: "sent" },
    run: { bucketId: "b-client", status: "done", startedAt: 0, outcome: "Replied with upload steps · LC-409", steps: steps(["Read thread", "Drafted reply", "Sent reply", "Logged LC-409"], "Gmail") } }),
  item("h4", { ownerBucketId: "b-news", title: "Product Hunt daily", workspaceId: "w-pa", run: { bucketId: "b-news", status: "done", startedAt: 0, outcome: "Archived", steps: steps(["Archived it"], "Gmail") } }),
  item("h5", { ownerBucketId: "b-news", title: "Conference invite spam", workspaceId: "w-pa", run: { bucketId: "b-news", status: "done", startedAt: 0, outcome: "Archived", steps: steps(["Archived it"], "Gmail") } }),
  item("w1", { status: "waiting", title: "Quote follow-up", waiting: { on: "Dana at CBAS", what: "approve the quote" } }),
  item("w2", { status: "waiting", title: "Invoice question", workspaceId: "w-pa", waiting: { on: "Priya", what: "send logo files" } }),
  item("r1", { status: "needs_review", followThrough: true, title: "Pilot reply to Steven", run: { bucketId: "b-client", status: "handed_off", startedAt: 0, after: "Waiting on the fix, then reply to Steven", steps: [] } }),
];

export const testState: ScoutState = {
  sample: true,
  items: {
    version: 3, generated: NOW, lastSyncedAt: NOW - 2 * 60000, sources,
    workspaces: [
      { id: "w-lc", name: "LiveCase", color: "#3b82f6", order: 1, collapsed: false },
      { id: "w-pa", name: "Parent Association", color: "#8b5cf6", order: 2, collapsed: false },
    ],
    items,
  },
  buckets: {
    version: 2, buckets,
    rulesLearned: [
      { id: "rl1", bucketId: "b-client", whenText: "a client asks about pilot pricing", thenText: "attach the price sheet", learnedFrom: "your edit on Steven Hyde", createdAt: NOW, undone: false },
      { id: "rl2", bucketId: "b-news", whenText: "promo from Acme", thenText: "archive", createdAt: NOW, undone: true },
    ],
  },
  checks: { version: 1, checks: [] },
};

export const testCheck: InflowCheck = {
  id: "chk1", startedAt: at(8, 10), since: at(23, 40, 15),
  counts: { in: 12, sorted: 12, handled: 5, waiting: 2, toCheck: 4, workspaces: 2, buckets: 3, sources: 4 },
  decisions: [], rulesLearned: [], timeSavedMinutes: 160,
};

export const finishedCheck: InflowCheck = {
  ...testCheck, finishedAt: at(8, 16), nextCheckAt: at(11, 0), rulesLearned: ["rl1", "rl2"],
  decisions: [
    { itemId: "c1", action: "approve", at: at(8, 11) },
    { itemId: "g1", action: "edit", at: at(8, 12) },
    { itemId: "h3", action: "ignore", at: at(8, 13) },
    { itemId: "h4", action: "ignore", at: at(8, 14) },
    { itemId: "h5", action: "ignore", at: at(8, 15) },
  ],
};
