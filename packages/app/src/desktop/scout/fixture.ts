/**
 * Deterministic sample data reproducing the V6 design: 142 in since 11:40 PM, 118 handled by 7 buckets,
 * 15 waiting, 9 to check. No Math.random, no Date.now. Shown with a "sample data" label until real files exist.
 */
import { NOW, SRC, WS, fixtureBuckets, fixtureInboxFor, fixtureRulesLearned } from "./fixture-buckets";
import { ACCOUNT, LABEL, P, SINCE, at, handledItems, item, supportHistory, toCheckItems, waitingItems } from "./fixture-items";
import type { InflowCheck, Item, ItemData, ItemStatus, ItemType, ScoutState, Source, SourceKind, Workspace } from "./types";

export { NOW as FIXTURE_NOW };
const MIN = 60_000;

const KIND: Record<string, SourceKind> = { [SRC.slackLc]: "slack", [SRC.slackRs]: "slack", [SRC.meetLc]: "meet", [SRC.zoomRs]: "zoom" };
const WS_OF_SOURCE: Record<string, string> = { [SRC.gmailLc]: WS.lc, [SRC.slackLc]: WS.lc, [SRC.meetLc]: WS.lc, [SRC.gmailRs]: WS.rs, [SRC.slackRs]: WS.rs, [SRC.zoomRs]: WS.rs, [SRC.gmailPa]: WS.pa, [SRC.gmailPe]: WS.pe, [SRC.gmailDev]: WS.pe };
const SOURCES: Source[] = Object.keys(LABEL).map((id, i) => ({
  id, kind: KIND[id] ?? "gmail", account: ACCOUNT[id], label: LABEL[id], workspaceId: WS_OF_SOURCE[id], syncState: "live", paused: false,
  lastSyncedAt: NOW - (2 + (i % 4)) * MIN, harnessAccount: "Claude · Work",
}));

const WORKSPACES: Workspace[] = [
  { id: WS.lc, name: "LiveCase", color: "#2f6fed", order: 0, collapsed: false },
  { id: WS.rs, name: "Recursive Solutions", color: "#8b5cf6", order: 1, collapsed: false },
  { id: WS.pa, name: "Parent Association", color: "#16a34a", order: 2, collapsed: false },
  { id: WS.pe, name: "Personal", color: "#f59e0b", order: 3, collapsed: false },
  { id: "ws-spa", name: "School PA", color: "#0ea5e9", order: 4, collapsed: true },
  { id: "ws-home", name: "Home", color: "#a16207", order: 5, collapsed: true },
  { id: "ws-af", name: "App Factory", color: "#ef4444", order: 6, collapsed: true },
  { id: "ws-aij", name: "AI Juicing", color: "#14b8a6", order: 7, collapsed: true },
  { id: "ws-inv", name: "Investing", color: "#64748b", order: 8, collapsed: true },
  { id: "ws-fr", name: "Freddai", color: "#f97316", order: 9, collapsed: true },
];
/** Sample groups the overview-only items come from: id, workspace. Only the workspace is kept on an item (its inbox decides where it sits). */
const PROJECT_SEED: [string, string][] = [
  ["p-sales", WS.lc], ["p-support", WS.lc], ["p-authors", WS.lc], ["p-product", WS.lc],
  ["p-clients", WS.rs], ["p-marketing", WS.rs], ["p-tucky", WS.rs],
  ["p-board", WS.pa], ["p-bookfair", WS.pa], ["p-family", WS.pe], ["p-admin", WS.pe],
  ["p-spa-teachers", "ws-spa"], ["p-spa-events", "ws-spa"], ["p-home-repairs", "ws-home"], ["p-build", "ws-af"],
  ["p-aij-content", "ws-aij"], ["p-inv-portfolio", "ws-inv"], ["p-community", "ws-fr"],
];

type Lane = "focus" | "backlog";
/** Overview-only items: received before the inflow window, so they never count in the pipeline. */
function overviewItems(): Item[] {
  const wsOf = (project: string) => PROJECT_SEED.find(p => p[0] === project)![1];
  const srcOf = (ws: string) => ws === WS.lc ? SRC.gmailLc : ws === WS.rs ? SRC.gmailRs : ws === WS.pa ? SRC.gmailPa : ws === WS.pe ? SRC.gmailPe : SRC.gmailDev;
  const o = (id: string, project: string, type: ItemType, title: string, lane: Lane, extra: Partial<Item> & { status?: ItemStatus; data?: ItemData; body?: string } = {}) => {
    const ws = wsOf(project);
    return item({ id, sourceId: srcOf(ws), type, title, workspaceId: ws, status: "needs_review", lane, receivedAt: at(-1, 9 + (id.length % 8), (id.charCodeAt(3) * 3) % 60), ...extra });
  };
  return [
    o("o-acme", "p-sales", "email", "Reply to Acme about pricing", "focus", { from: P("Jordan Lee", "jordan@acme.example", "Acme"), suggestion: { text: "Can draft a reply", confidence: 0.86 }, isNew: true, body: "Hi, what does pricing look like for 200 students?" }),
    o("o-northwind", "p-sales", "event", "Demo with Northwind", "backlog", { from: P("Kyle Novak", "kyle@northwind.example", "Northwind Learning"), receivedAt: at(-2, 11), data: { kind: "event", start: at(1, 14), end: at(1, 14, 45), linkKind: "meet", link: "https://meet.example/northwind", attendees: [P("Kyle Novak", "kyle@northwind.example"), P("Denis Duvauchelle")] } }),
    o("o-trial", "p-sales", "todo", "Trial follow-up sequence", "backlog", { status: "done" }),
    o("o-proposal", "p-sales", "todo", "Proposal for a new client", "backlog", { status: "done" }),
    o("o-sam", "p-sales", "contact", "Sam, design studio founder", "backlog", { status: "done", from: P("Sam Ortega", "sam@studio.example", "Ortega Studio") }),
    o("o-pr42", "p-support", "code", "Review PR #42 · sync engine", "focus", { receivedAt: at(-1, 16), data: { kind: "code", repo: "livecase-app", branch: "sync-engine", pr: { number: 42, url: "https://github.example/livecase-app/pull/42", checks: "passing" }, diffSummary: "Rewrites the offline sync queue" } }),
    o("o-login", "p-support", "code", "Fix login redirect loop", "focus", { autoRun: { text: "Agent is fixing it in livecase-app", confidence: 0.91, undoable: false }, isNew: true, data: { kind: "code", repo: "livecase-app", ticket: "LC-433", customersAffected: 2, report: "Users bounce between /login and /home after SSO." } }),
    o("o-sso", "p-support", "email", "School asks about SSO", "focus", { from: P("Marcus Bell", "marcus@school.example", "Lakeview School"), body: "Do you support SAML SSO for our district?" }),
    o("o-discord", "p-product", "notification", "3 feature requests from Discord", "focus", { autoRun: { text: "Auto-ran: logged 3 issues", confidence: 0.95, undoable: true }, isNew: true, data: { kind: "notification", app: "Discord", body: "3 new requests in #feature-requests" } }),
    o("o-export", "p-product", "todo", "Spec the roadmap export", "backlog"),
    o("o-authnotes", "p-authors", "note", "Authors office hours notes", "backlog"),
    o("o-chapter", "p-authors", "todo", "Review chapter 4 case study", "backlog"),
    o("o-mantle", "p-clients", "todo", "Mantle Tax kickoff agenda", "focus", { status: "needs_review", followThrough: true }),
    o("o-renewal", "p-clients", "todo", "Roadmap Tax contract renewal", "backlog"),
    o("o-blog", "p-marketing", "todo", "Draft the Q1 blog calendar", "backlog"),
    o("o-webflow", "p-marketing", "email", "Webflow agency intro", "backlog", { status: "snoozed", snoozedUntil: at(2, 9) }),
    o("o-tucky", "p-tucky", "todo", "Tucky onboarding flow", "backlog"),
    o("o-board", "p-board", "todo", "Board meeting agenda", "focus", { status: "needs_review", followThrough: true }),
    o("o-volunteers", "p-bookfair", "todo", "Book fair volunteer sign-ups", "focus"),
    o("o-posters", "p-bookfair", "todo", "Order posters", "backlog"),
    o("o-dentist", "p-family", "todo", "Book the kids' dentist", "backlog"),
    o("o-passport", "p-admin", "todo", "Renew passport", "focus"),
    o("o-taxdocs", "p-admin", "todo", "Gather tax documents", "backlog", { status: "snoozed", snoozedUntil: at(5, 9) }),
    o("o-steven", "p-sales", "todo", "Follow up with Steven after the Safari fix", "backlog", { status: "needs_review", followThrough: true }),
    o("o-spa", "p-spa-teachers", "todo", "Teacher appreciation week plan", "focus"),
    o("o-home", "p-home-repairs", "todo", "Fix the garage door sensor", "backlog"),
    o("o-testflight", "p-build", "todo", "Ship TestFlight build 14", "focus"),
    o("o-aij", "p-aij-content", "todo", "Script the cold-press video", "backlog"),
    o("o-inv", "p-inv-portfolio", "todo", "Rebalance the portfolio", "backlog"),
    o("o-community", "p-community", "todo", "Reply to the Discord feature thread", "backlog"),
  ];
}

function checks(): InflowCheck[] {
  return [
    { id: "chk-prev", startedAt: at(-1, 23, 31), finishedAt: at(-1, 23, 40), since: at(-1, 17, 5), counts: { in: 63, sorted: 63, handled: 54, waiting: 5, toCheck: 4, workspaces: 4, buckets: 6, sources: 9 },
      decisions: [{ itemId: "prev-1", action: "approve", at: at(-1, 23, 33) }, { itemId: "prev-2", action: "edit", at: at(-1, 23, 35) }], rulesLearned: ["rl-1"], timeSavedMinutes: 95 },
    { id: "chk-current", startedAt: NOW, since: SINCE, counts: { in: 142, sorted: 142, handled: 118, waiting: 15, toCheck: 9, workspaces: 4, buckets: 7, sources: 9 }, decisions: [], rulesLearned: [], timeSavedMinutes: 160, nextCheckAt: at(0, 11) },
  ];
}

export function fixtureState(): ScoutState {
  // An item belongs to its inbox's workspace.
  // An item is in its inbox's workspace, and a bucket belongs to exactly one inbox, so mail a bucket owns is from that inbox.
  const items = [...toCheckItems(), ...handledItems(), ...waitingItems(), ...supportHistory(), ...overviewItems()]
    .map(i => (i.ownerBucketId ? { ...i, sourceId: fixtureInboxFor(i.ownerBucketId, i.sourceId) } : i))
    .map(i => (WS_OF_SOURCE[i.sourceId] ? { ...i, workspaceId: WS_OF_SOURCE[i.sourceId]! } : i));
  return {
    sample: true,
    items: { version: 3, generated: NOW, lastSyncedAt: NOW - 2 * MIN, sources: SOURCES.map(s => ({ ...s })), workspaces: WORKSPACES.map(w => ({ ...w })), items },
    buckets: { version: 2, buckets: fixtureBuckets(), rulesLearned: fixtureRulesLearned() },
    checks: { version: 1, checks: checks() },
  };
}
