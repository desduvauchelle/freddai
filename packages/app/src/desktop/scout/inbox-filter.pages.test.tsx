// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedView } from "./feed/FeedView";
import type { FeedApi } from "./feed/feed-api";
import type { FeedEntry } from "./feed/feed-model";
import { RulesBucketList } from "./rules/RulesBucketList";
import { RulesPage } from "./rules/RulesPage";
import { Overview } from "./overview/Overview";
import { ActivityView } from "./activity/ActivityView";
import { buildActivity } from "./activity/activity-model";
import { ConversationsView } from "./conversations/ConversationsView";
import { threadInboxes } from "./conversations/conversations-model";
import { makeProposal } from "./fixture-proposals";
import { makeTestState, TEST_NOW } from "./overview/test-state";
import { bucketOn, LC, PA, ScopedInbox, storeInbox, withBuckets } from "./inbox-test";
import type { NotePass } from "./auto-api";
import type { Note, ScoutState } from "./types";

beforeEach(() => { localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

const base = makeTestState();
const chips = () => screen.queryAllByTestId("inbox-chip").map(c => c.textContent);

describe("Feed under the inbox filter", () => {
  const mk = (id: string, account: string, ago: number): FeedEntry => ({
    id, itemId: `i-${id}`, account, threadId: `t-${id}`, messageId: `m-${id}`, bucketId: "news", bucketName: "News", fromName: "Ann", fromEmail: "ann@acme.example", subject: `Subject ${id}`, summary: `Summary ${id}`, highlights: [],
    receivedAt: new Date(TEST_NOW - ago).toISOString(), createdAt: new Date(TEST_NOW - ago).toISOString(),
  });
  const LCA = "luc@livecase.example", PAA = "pa@school.example";
  const feed = (listOnly: Pick<FeedApi, "list">, over: Partial<Parameters<typeof FeedView>[0]> = {}) => render(<ScopedInbox state={base}><FeedView api={{ markRead: vi.fn(async () => ({ marked: 0 })), ...listOnly }} now={TEST_NOW} onOpenEntry={vi.fn()} onOpenRules={vi.fn()} {...over} /></ScopedInbox>);
  const both = [mk("a", LCA, 1000), mk("b", PAA, 2000), mk("c", LCA, 3000)];

  it("under All shows every entry with its inbox chip", async () => {
    feed({ list: vi.fn(async () => ({ entries: both })) });
    await screen.findByTestId("feed-post-a");
    expect(screen.getAllByTestId(/^feed-post-/)).toHaveLength(3);
    expect(chips()).toEqual(["luc@livecase.example", "PA - Board", "luc@livecase.example"]);
  });

  it("with an inbox picked asks the host for that account only, lists only its entries, and shows no chips", async () => {
    storeInbox(LC);
    const list = vi.fn(async () => ({ entries: both })); // an unfiltered answer must still be filtered on screen
    feed({ list });
    await screen.findByTestId("feed-post-a");
    expect(list).toHaveBeenCalledWith({ limit: 20, account: LCA });
    expect(screen.getAllByTestId(/^feed-post-/).map(e => e.getAttribute("data-testid"))).toEqual(["feed-post-a", "feed-post-c"]);
    expect(chips()).toEqual([]);
  });

  it("keeps load more working in a filtered view: later pages are asked for with the same account and the cursor", async () => {
    storeInbox(PA);
    const list = vi.fn(async (args: { before?: string }) => args.before ? { entries: [mk("old", PAA, 90_000)] } : { entries: [mk("b", PAA, 2000)], nextBefore: "cursor-1" });
    class IO { cb: (h: unknown[]) => void; constructor(cb: (h: unknown[]) => void) { this.cb = cb; } observe() { this.cb([{ isIntersecting: true }]); } disconnect() {} }
    vi.stubGlobal("IntersectionObserver", IO);
    feed({ list: list as unknown as FeedApi["list"] });
    await screen.findByTestId("feed-post-old");
    expect(list).toHaveBeenCalledWith({ limit: 20, before: "cursor-1", account: PAA });
    vi.unstubAllGlobals();
  });

  it("switching inbox restarts paging for the new inbox", async () => {
    const list = vi.fn(async (args: { account?: string }) => ({ entries: args.account === PAA ? [mk("b", PAA, 2000)] : both }));
    feed({ list });
    await screen.findByTestId("feed-post-a");
    fireEvent.click(screen.getByRole("radio", { name: "PA - Board" }));
    await waitFor(() => expect(list).toHaveBeenCalledWith({ limit: 20, account: PAA }));
    await waitFor(() => expect(screen.queryByTestId("feed-post-a")).toBeNull());
    expect(screen.getByTestId("feed-post-b")).toBeTruthy();
  });

  it("says why it is empty, and Show all inboxes brings the other entries back", async () => {
    storeInbox(PA);
    feed({ list: vi.fn(async (args: { account?: string }) => ({ entries: args.account ? [] : both })) });
    const empty = await screen.findByTestId("feed-inbox-empty");
    expect(empty.textContent).toContain("No feed entries from PA - Board yet.");
    expect(screen.queryByTestId("feed-empty")).toBeNull();
    fireEvent.click(within(empty).getByRole("button", { name: "Show all inboxes" }));
    await screen.findByTestId("feed-post-a");
    expect(localStorage.getItem("freddai.scout.inboxFilter")).toBe("all");
  });

  it("filters sample entries on the client (no host call)", () => {
    storeInbox(LC);
    const list = vi.fn();
    feed({ list }, { sampleEntries: both });
    expect(list).not.toHaveBeenCalled();
    expect(screen.getAllByTestId(/^feed-post-/)).toHaveLength(2);
  });
});

describe("Buckets under the inbox filter", () => {
  const buckets = [bucketOn("b-lc", "LC only", [LC]), bucketOn("b-pa", "PA only", [PA]), bucketOn("b-lc2", "LC second", [LC]), bucketOn("b-none", "No inbox bucket", [])];
  const st = withBuckets(base, buckets);
  const list = (state: ScoutState = st) => render(<ScopedInbox state={state}><RulesBucketList state={state} onSelect={vi.fn()} onNew={vi.fn()} /></ScopedInbox>);
  const rows = () => screen.queryAllByTestId(/^rule-row-/).map(r => r.getAttribute("data-testid")!.replace("rule-row-", ""));

  it("under All lists every bucket, the unbound one under No inbox chosen, with an inbox chip on single-inbox rows", () => {
    list();
    expect(rows().sort()).toEqual(["b-lc", "b-lc2", "b-none", "b-pa"]);
    expect(screen.getByTestId("group-__unbound")).toBeTruthy();
    expect(within(screen.getByTestId("rule-row-b-lc")).getByTestId("inbox-chip").textContent).toBe("luc@livecase.example");
    expect(within(screen.getByTestId("rule-row-b-pa")).getByTestId("inbox-chip").textContent).toBe("PA - Board");
    expect(within(screen.getByTestId("rule-row-b-lc2")).getByTestId("inbox-chip").textContent).toBe("luc@livecase.example");
    expect(screen.queryByText(/\d inboxes/)).toBeNull(); // a bucket belongs to exactly one inbox: no "N inboxes" chip
  });

  it("with an inbox picked shows only that inbox's buckets, hides unbound ones, and drops the chips", () => {
    storeInbox(LC);
    list();
    expect(rows().sort()).toEqual(["b-lc", "b-lc2"]);
    expect(screen.queryByTestId("group-__unbound")).toBeNull();
    expect(screen.queryByTestId("inbox-chip")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "PA - Board" }));
    expect(rows().sort()).toEqual(["b-pa"]);
  });

  it("says why the list is empty, with a reset button", () => {
    storeInbox(PA);
    list(withBuckets(base, [bucketOn("b-lc", "LC only", [LC])]));
    expect(screen.getByTestId("inbox-empty").textContent).toContain("No buckets from PA - Board yet.");
    fireEvent.click(screen.getByRole("button", { name: "Show all inboxes" }));
    expect(rows()).toEqual(["b-lc"]);
  });

  it("keeps the open bucket in the editor when a newly picked inbox does not cover it (the list is filtered, the editor is not), and names its inboxes next to the title", () => {
    storeInbox(LC);
    render(<ScopedInbox state={st}><RulesPage state={st} selectedId="b-pa" onSelect={vi.fn()} onNew={vi.fn()} onSave={vi.fn(async () => undefined)} notify={vi.fn()} /></ScopedInbox>);
    expect(rows()).not.toContain("b-pa");
    expect((screen.getByLabelText("Bucket name") as HTMLInputElement).value).toBe("PA only");
    expect(within(screen.getByTestId("bucket-header-inboxes")).getAllByText("PA - Board")).toHaveLength(1);
  });

  it("the editor header says when a bucket has no inbox", () => {
    render(<ScopedInbox state={st}><RulesPage state={st} selectedId="b-none" onSelect={vi.fn()} onNew={vi.fn()} onSave={vi.fn(async () => undefined)} notify={vi.fn()} /></ScopedInbox>);
    expect(screen.getByTestId("bucket-header-inboxes").textContent).toBe("No inbox chosen");
  });
});

describe("Overview and notes under the inbox filter", () => {
  const notes: Note[] = [
    { id: "n-b1", title: "Support note", bucketId: "b1", stepId: "s", workspaceId: "lc", markdown: "x", updatedAt: TEST_NOW - 1000 },
    { id: "n-lc", title: "LC only note", bucketId: "b-lc", stepId: "s", workspaceId: "lc", markdown: "x", updatedAt: TEST_NOW - 2000 },
    { id: "n-pa", title: "PA only note", bucketId: "b-pa", stepId: "s", workspaceId: "pa", markdown: "x", updatedAt: TEST_NOW - 3000 },
    { id: "n-gone", title: "Orphan note", bucketId: "deleted", stepId: "s", markdown: "x", updatedAt: TEST_NOW - 4000 },
  ];
  const st = withBuckets(base, [...base.buckets.buckets, bucketOn("b-lc", "LC only", [LC]), bucketOn("b-pa", "PA only", [PA])]);
  const show = () => render(<ScopedInbox state={st}><Overview state={st} now={TEST_NOW} notes={notes} onOpenItem={vi.fn()} onSeeWrapUp={vi.fn()} onRunInflowNow={vi.fn()} onOpenInflow={vi.fn()} /></ScopedInbox>);
  const noteTitles = () => screen.queryAllByTestId("tile-note").map(n => n.getAttribute("aria-label")!.replace(/^Note (.*), (un)?read$/, "$1")).sort();

  it("under All is the whole dashboard", () => {
    show();
    expect(screen.getByTestId("tile-s-gmail-lc")).toBeTruthy();
    expect(screen.getByTestId("tile-s-gmail-pa")).toBeTruthy();
    expect(screen.getByTestId("tile-s-slack-lc")).toBeTruthy();
    expect(noteTitles()).toEqual(["LC only note", "Orphan note", "PA only note", "Support note"]);
  });

  it("with an inbox picked shows only its card under its workspace heading, and only notes of buckets covering it", () => {
    storeInbox(PA);
    show();
    expect(screen.getByTestId("tile-s-gmail-pa")).toBeTruthy();
    expect(screen.queryByTestId("tile-s-gmail-lc")).toBeNull();
    expect(screen.queryByTestId("tile-s-slack-lc")).toBeNull();
    expect(screen.getByTestId("section-pa")).toBeTruthy();
    expect(screen.queryByTestId("section-lc")).toBeNull();
    expect(screen.queryByTestId("section-rs")).toBeNull();
    expect(noteTitles()).toEqual(["PA only note"]);
    expect(screen.queryByTestId("tile-unassigned-notes")).toBeNull();
    expect(screen.getByTestId("summary-need").textContent).toBe("0 need you");
  });

  it("totals follow the picked inbox", () => {
    const more = { ...st, items: { ...st.items, items: st.items.items.map(i => (i.id === "i8" ? { ...i, status: "needs_review" as const } : i)) } };
    const need = () => screen.getByTestId("summary-need").textContent;
    const { unmount } = render(<ScopedInbox state={more}><Overview state={more} now={TEST_NOW} onOpenItem={vi.fn()} onSeeWrapUp={vi.fn()} onRunInflowNow={vi.fn()} onOpenInflow={vi.fn()} /></ScopedInbox>);
    expect(need()).toBe("2 need you"); // the Recursive calendar item and the LiveCase mail
    unmount();
    storeInbox(LC);
    render(<ScopedInbox state={more}><Overview state={more} now={TEST_NOW} onOpenItem={vi.fn()} onSeeWrapUp={vi.fn()} onRunInflowNow={vi.fn()} onOpenInflow={vi.fn()} /></ScopedInbox>);
    expect(need()).toBe("1 need you");
  });
});

describe("Activity under the inbox filter", () => {
  const T = 1_800_000_000_000;
  const st = withBuckets(base, [...base.buckets.buckets, bucketOn("b-lc", "LC only", [LC]), bucketOn("b-pa", "PA only", [PA]), bucketOn("b-none", "No inbox yet", [])]);
  const run = (id: string, item: string, bucket: string, at: number) => makeProposal({ id, item_id: item, bucket_id: bucket, state: "executed", created_at: T - at });
  const proposals = [
    run("p-lc", "i1", "b1", 1000), // item in LC, its bucket is on LC
    run("p-pa", "i9", "b-pa", 2000), // item in PA, its bucket is on PA
    run("p-gone-single", "missing", "b-pa", 3000), // no item, bucket with one inbox
    run("p-gone-multi", "missing2", "b-none", 4000), // no item, bucket with no inbox yet: no inbox at all
  ];
  const passes: NotePass[] = [{ thread: "t1", bucket_id: "b-lc", step_id: "n1", note_id: "n", title: "Weekly", summary: null, changed: false, restore_at: null, at: T - 5000 }];
  const api = { proposals: vi.fn(async () => ({ proposals })), notePasses: vi.fn(async () => ({ passes })) } as unknown as Parameters<typeof ActivityView>[0]["api"];
  const ids = () => screen.queryAllByTestId(/^activity-row-/).map(r => r.getAttribute("data-testid")!.replace("activity-row-", ""));

  it("resolves each row's inbox from its item, never from the bucket alone", () => {
    const rows = buildActivity({ proposals, passes, buckets: st.buckets.buckets, items: st.items.items, sources: st.items.sources });
    const sid = Object.fromEntries(rows.map(r => [r.id, r.sourceId]));
    expect(sid).toEqual({ "p-p-lc": LC, "p-p-pa": PA, "p-p-gone-single": PA, "p-p-gone-multi": undefined, [`n-t1-${T - 5000}`]: LC });
    expect(buildActivity({ proposals, passes, buckets: st.buckets.buckets, items: st.items.items, sources: st.items.sources, inbox: PA }).map(r => r.id)).toEqual(["p-p-pa", "p-p-gone-single"]);
  });

  it("under All lists every row with an inbox chip; a picked inbox filters rows and drops the chips", async () => {
    const { unmount } = render(<ScopedInbox state={st}><ActivityView state={st} api={api} onOpenBucket={vi.fn()} /></ScopedInbox>);
    await screen.findByTestId("activity-row-p-p-lc");
    expect(ids()).toHaveLength(5);
    expect(within(screen.getByTestId("activity-row-p-p-lc")).getByTestId("inbox-chip").textContent).toBe("luc@livecase.example");
    expect(within(screen.getByTestId("activity-row-p-p-gone-multi")).queryByTestId("inbox-chip")).toBeNull();
    unmount();
    storeInbox(LC);
    render(<ScopedInbox state={st}><ActivityView state={st} api={api} onOpenBucket={vi.fn()} /></ScopedInbox>);
    await screen.findByTestId("activity-row-p-p-lc");
    expect(ids().sort()).toEqual([`n-t1-${T - 5000}`, "p-p-lc"].sort());
    expect(chips()).toEqual([]);
  });

  it("says why it is empty under an inbox with nothing, with a reset button", async () => {
    storeInbox(PA);
    render(<ScopedInbox state={st}><ActivityView state={st} api={{ proposals: vi.fn(async () => ({ proposals: [] })), notePasses: vi.fn(async () => ({ passes: [] })) } as never} onOpenBucket={vi.fn()} /></ScopedInbox>);
    const empty = await screen.findByTestId("activity-inbox-empty");
    expect(empty.textContent).toContain("No activity from PA - Board yet.");
    fireEvent.click(within(empty).getByRole("button", { name: "Show all inboxes" }));
    expect(await screen.findByTestId("activity-empty")).toBeTruthy();
  });

  it("a sync row shows only the picked inbox's part, and nothing while it has no per-inbox detail", () => {
    const done = { phase: "done", result: { syncedAt: T, matched: 0, proposed: 0, executed: 0, sources: [{ sourceId: LC, newItems: 2 }, { sourceId: PA, newItems: 0, error: "token expired" }], errors: ["other"] } } as never;
    const only = buildActivity({ proposals: [], passes: [], buckets: [], items: [], sources: st.items.sources, sync: done, inbox: PA });
    expect(only).toHaveLength(1);
    expect(only[0]!.errors).toEqual(["PA - Board: token expired"]);
    expect(buildActivity({ proposals: [], passes: [], buckets: [], items: [], sources: st.items.sources, sync: { phase: "syncing" } as never, inbox: PA })).toEqual([]);
    expect(buildActivity({ proposals: [], passes: [], buckets: [], items: [], sources: st.items.sources, sync: done }).find(r => r.kind === "sync")!.errors).toContain("other");
  });
});

describe("Automation threads under the inbox filter", () => {
  const sess = (id: string, updated: number) => ({ id, title: `Thread ${id}`, project: "p", status: "done", updated, origin: { kind: "scout_run" } });
  const sessions = [sess("th-lc", 4000), sess("th-pa", 3000), sess("th-skill", 2000), sess("th-note", 1000), sess("th-none", 500)];
  const proposals = [
    makeProposal({ id: "a", item_id: "i1", run_thread: "th-lc" }),
    makeProposal({ id: "b", item_id: "i9", run_thread: null, results: [{ step_id: "s", claim_id: null, state: "executed", evidence: { thread: "th-skill" } }] }),
    makeProposal({ id: "c", item_id: "i9", run_thread: "th-pa" }),
  ];
  const passes: NotePass[] = [{ thread: "th-note", bucket_id: "b-lc", step_id: "n", note_id: "n", title: "T", summary: null, changed: false, restore_at: null, at: 1 }];
  const st = withBuckets(base, [...base.buckets.buckets, bucketOn("b-lc", "LC only", [LC])]);
  const show = () => render(<ScopedInbox state={st}><ConversationsView sessions={sessions} now={10_000} state={st} sampleProposals={proposals} api={{ proposals: vi.fn(async () => ({ proposals })), notePasses: vi.fn(async () => ({ passes })) } as never} /></ScopedInbox>);
  const threads = () => screen.queryAllByTestId(/^conversation-/).map(r => r.getAttribute("data-testid")!.replace("conversation-", ""));

  it("traces a thread to its item's inbox (run thread, skill thread) or its single-inbox bucket (note pass)", () => {
    const map = threadInboxes({ proposals, passes, items: st.items.items, buckets: st.buckets.buckets });
    expect(Object.fromEntries(map)).toEqual({ "th-lc": LC, "th-pa": PA, "th-skill": PA, "th-note": LC });
  });

  it("under All lists every thread with a chip where the inbox is known", () => {
    show();
    expect(threads()).toEqual(["th-lc", "th-pa", "th-skill", "th-note", "th-none"]);
    expect(within(screen.getByTestId("conversation-th-lc")).getByTestId("inbox-chip").textContent).toBe("luc@livecase.example");
    expect(within(screen.getByTestId("conversation-th-none")).queryByTestId("inbox-chip")).toBeNull();
  });

  it("with an inbox picked lists only its threads; threads with no inbox show only under All", () => {
    storeInbox(PA);
    show();
    expect(threads()).toEqual(["th-pa", "th-skill"]);
    expect(chips()).toEqual([]);
  });

  it("says why it is empty", () => {
    storeInbox(PA);
    render(<ScopedInbox state={st}><ConversationsView sessions={[sess("th-lc", 1)]} now={10_000} state={st} sampleProposals={[proposals[0]!]} /></ScopedInbox>);
    expect(screen.getByTestId("conversations-inbox-empty").textContent).toContain("No automation threads from PA - Board yet.");
    fireEvent.click(screen.getByRole("button", { name: "Show all inboxes" }));
    expect(screen.getByTestId("conversation-th-lc")).toBeTruthy();
  });

  it("a failed lookup is shown on the page, not hidden", async () => {
    render(<ScopedInbox state={st}><ConversationsView sessions={sessions} now={10_000} state={st} api={{ proposals: vi.fn(async () => { throw new Error("host down"); }), notePasses: vi.fn(async () => ({ passes: [] })) } as never} /></ScopedInbox>);
    expect((await screen.findByTestId("conversations-load-error")).textContent).toContain("host down");
  });
});
