import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InflowInbox } from "./InflowInbox";
import type { ArchiveMail, MarkReadMail } from "./archived";
import { flatAllView } from "./test-view";
import { makeProposal } from "../fixture-proposals";
import { approveRequestId } from "./approve-item";
import { Overview } from "../overview/Overview";
import { makeTestState, TEST_NOW } from "../overview/test-state";
import { NOW, testCheck, testState } from "./test-state";
import type { Bucket, Item, ScoutState } from "../types";
import type { ScoutAuto } from "../buckets/auto-model";
import type { AutoBucketState } from "../auto-api";
import { InboxFilter, InboxScopeProvider, useInboxFilterState } from "../InboxFilter";

/** What ScoutApp does around the page: one shared inbox filter (the bar above the page) feeding the Inflow list. */
function Scoped({ state: st, children }: { state: ScoutState; children: ReactNode }) {
  const scope = useInboxFilterState(st.items.sources);
  return <InboxScopeProvider value={scope}><InboxFilter />{children}</InboxScopeProvider>;
}

afterEach(() => { cleanup(); localStorage.clear(); });

const mail = (id: string, over: Partial<Item> = {}): Item => ({
  id, sourceId: "s-gmail-lc", type: "email", title: `Subject ${id}`, workspaceId: "w-lc", status: "new", lane: "focus",
  receivedAt: NOW - 3_600_000 - Number(id.replace(/\D/g, "") || 0) * 60_000, followThrough: false, pinned: false,
  data: { kind: "notification", app: "x" }, from: { name: `Sender ${id}`, email: `${id}@x.example` }, preview: `Preview of ${id}`, ...over,
});
const state: ScoutState = { ...testState, items: { ...testState.items, items: [...testState.items.items, mail("u1"), mail("u2", { sourceId: "s-gmail-pa" }), mail("u3", { sourceId: "s-gmail-pa" })] } };

function setup(over: Partial<Parameters<typeof InflowInbox>[0]> = {}) {
  const p = { onOpenItem: vi.fn(), onDecision: vi.fn(), onFinish: vi.fn(), onCreateBucket: vi.fn(), onMoveItem: vi.fn(async () => undefined as string | undefined) };
  render(<Scoped state={over.state ?? state}><InflowInbox state={state} now={NOW} check={testCheck} {...p} {...over} /></Scoped>);
  flatAllView();
  return p;
}
const rowIds = () => screen.getAllByTestId(/^inbox-row-/).map(r => r.getAttribute("data-testid")!.replace("inbox-row-", ""));
const check = (title: string) => fireEvent.click(screen.getByRole("checkbox", { name: `Select ${title}` }));

describe("InflowInbox", () => {
  it("shows the shared inflow summary on top: headline, five stages, time saved, Finish inflow", () => {
    setup();
    const sum = within(screen.getByTestId("inflow-summary"));
    expect(sum.getByRole("heading", { level: 1 }).textContent).toMatch(/^15 came in today\. \d+ handled\. 7 to double-check\.$/);
    for (const l of ["In", "Sorted", "Handled", "Waiting", "To check"]) expect(sum.getByText(l)).toBeTruthy();
    expect(sum.getByText("Time saved today")).toBeTruthy();
    expect(sum.getByRole("button", { name: "Finish inflow" })).toBeTruthy();
  });
  it("lists every unfinished email of the window newest first, flat, with header counts (handled ones are not listed on mount)", () => {
    setup();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("15 came in today. 5 handled. 7 to double-check.");
    const ids = rowIds();
    expect(ids).toHaveLength(10);
    expect(ids).not.toContain("h1");
    expect(screen.getByTestId("inbox-count").textContent).toBe("10 emails");
    expect(screen.queryByTestId(/^inbox-section-/)).toBeNull();
    const times = ids.map(id => state.items.items.find(i => i.id === id)!.receivedAt);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const row = within(screen.getByTestId("inbox-row-c1"));
    expect(row.getByText("Steven Hyde wants pilot pricing")).toBeTruthy();
    expect(row.getByRole("button", { name: /Bucket: Client requests/ })).toBeTruthy();
    expect(row.getByTestId("action-tag").textContent).toBe("Approve & send");
    const needs = row.getByTestId("needs-you");
    expect(needs.textContent).toBe("Review");
    expect(needs.getAttribute("title")).toBe("Needs you: a quote over $1,000 needs your OK");
    expect(needs.getAttribute("aria-label")).toBe("Needs you: a quote over $1,000 needs your OK");
    expect(within(screen.getByTestId("inbox-row-u1")).getByRole("button", { name: /Bucket: No bucket/ })).toBeTruthy();
    expect(screen.queryByTestId("inbox-row-h1")).toBeNull(); // already handled before this visit: not listed
  });

  it("the inbox filter narrows the rows and the count", () => {
    setup();
    fireEvent.click(screen.getByRole("radio", { name: "you@pa.example" }));
    expect(rowIds().sort()).toEqual(["u2", "u3"]);
    expect(screen.getByTestId("inbox-count").textContent).toBe("2 emails");
    expect(screen.getByRole("radio", { name: "you@pa.example" }).getAttribute("aria-checked")).toBe("true");
  });

  it("lists only sources switched on, once per account, and hides emails from paused or removed ones", () => {
    const base = state.items.sources.find(s => s.id === "s-gmail-pa")!;
    const sources = [...state.items.sources.map(s => (s.id === "s-gmail-pa" ? { ...s, paused: true } : s)),
      { ...base, id: "s-gone", account: "gone@x.example", paused: false, removed: true },
      { ...state.items.sources.find(s => s.id === "s-gmail-lc")!, id: "s-dupe", paused: false },
      { ...base, id: "s-extra", account: "extra@x.example", paused: false }];
    const st: ScoutState = { ...state, items: { ...state.items, sources, items: [...state.items.items, mail("u4", { sourceId: "s-gone" })] } };
    setup({ state: st });
    const options = within(screen.getByRole("radiogroup", { name: "Inbox" })).getAllByRole("radio").map(o => o.getAttribute("aria-label"));
    expect(options).toEqual(["All inboxes", "you@livecase.example", "extra@x.example"]);
    expect(options).not.toContain("you@pa.example");
    expect(options).not.toContain("gone@x.example");
    expect(new Set(options).size).toBe(options.length);
    expect(rowIds()).not.toContain("u2");
    expect(rowIds()).not.toContain("u4");
  });

  it("clicking a row opens the item panel with the queue", () => {
    const p = setup();
    fireEvent.click(within(screen.getByTestId("inbox-row-c1")).getByText("Steven Hyde wants pilot pricing"));
    expect(p.onOpenItem).toHaveBeenCalledTimes(1);
    expect(p.onOpenItem.mock.calls[0]![0]).toMatchObject({ itemId: "c1" });
    expect(p.onOpenItem.mock.calls[0]![0].queue).toContain("u1");
  });

  it("Group by bucket sections the rows and lists No bucket last", () => {
    setup({ trainingBucketIds: new Set(["b-bug"]) });
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const sections = screen.getAllByTestId(/^inbox-section-/).map(s => s.getAttribute("data-testid"));
    expect(sections[sections.length - 1]).toBe("inbox-section-none");
    expect(sections).toEqual(["inbox-section-b-bug", "inbox-section-b-client", "inbox-section-none"]);
    expect(within(screen.getByTestId("inbox-section-b-bug")).queryByText("Baby monitor")).toBeNull();
    // A bucket belongs to exactly one inbox: its header names that inbox (never "N workspaces").
    expect(within(screen.getByTestId("inbox-section-b-client")).queryByText(/\d workspaces/)).toBeNull();
    expect(within(screen.getByTestId("inbox-section-b-client")).getByTestId("group-inbox-b-client").textContent).toContain("Gmail · LiveCase");
    expect(within(screen.getByTestId("inbox-section-b-bug")).getByTestId("group-inbox-b-bug").textContent).toBe("LiveCase › Gmail · LiveCase");
    expect(within(screen.getByTestId("inbox-section-none")).getAllByTestId(/^inbox-row-/).length).toBeGreaterThanOrEqual(3);
    // collapsible
    const none = screen.getByTestId("inbox-section-none");
    fireEvent.click(within(none).getByRole("button", { expanded: true }));
    expect(within(none).queryAllByTestId(/^inbox-row-/)).toHaveLength(0);
  });

  it("Approve bucket: failures sharing one reason name it once; a still-running skill is counted separately", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const archiveBuckets = state.buckets.buckets.map(b => (b.id === "b-bug" ? { ...b, steps: [{ id: "s1", kind: "archive" as const, label: "Archive" }] } : b));
    const runState = { ...state, sample: false, buckets: { ...state.buckets, buckets: archiveBuckets } };
    const runItem = vi.fn()
      .mockResolvedValueOnce({ proposal: { id: "pa", state: "failed", results: [{ step_id: "s1", state: "failed", error: "Gmail 403" }] } })
      .mockResolvedValueOnce({ proposal: { id: "pb", state: "executing", actions: [{ step_id: "s1", kind: "use_skill", args: { skill: "tone" } }], results: [{ step_id: "s1", state: "running" }] } });
    const runApi = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b-bug", current_revision: "r1" }] })), runItem } as never;
    setup({ state: runState, runApi });
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    fireEvent.click(within(screen.getByTestId("inbox-section-b-bug")).getByRole("button", { name: "Approve (2)" }));
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toMatch(/Approved 0 of 2 \(.*\), 1 still running, 1 failed: .*\. Reason: Gmail 403$/));
  });
  describe("Approve on a row whose host proposal is stale or pending", () => {
    const run = async (propState: string, refuseAsStale = false) => {
      const prop = makeProposal({ id: "sp1", item_id: "c1", bucket_id: "b-client", state: propState as never, actions: [{ step_id: "s1", kind: "archive", tool: "Gmail", support: "enforced", account: "a", destination: null, args: {}, args_hash: "h" }] });
      const pc = {
        sample: false, available: true, loading: false, retrying: false, loaded: true, proposals: [prop], history: [], pendingCount: 0,
        byItem: (id: string) => (id === "c1" ? prop : undefined), card: () => ({ busy: false, stale: false, polling: false }), batch: () => undefined,
        approve: vi.fn(async () => !refuseAsStale), result: () => (refuseAsStale ? { error: "Bucket changed since this was proposed; review the current rule" } : undefined), ignore: vi.fn(async () => true), notNow: vi.fn(async () => true), approveAll: vi.fn(async () => {}), undo: vi.fn(),
        reload: vi.fn(async () => {}),
      };
      const buckets = state.buckets.buckets.map(b => (b.id === "b-client" ? { ...b, steps: [{ id: "s1", kind: "archive" as const, label: "Archive" }] } : b));
      const runState = { ...state, sample: false, buckets: { ...state.buckets, buckets } };
      const runItem = vi.fn(async () => ({ proposal: { id: "p2", state: "executed", results: [{ step_id: "s1", state: "executed" }] } }));
      const runApi = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b-client", current_revision: "r1" }] })), runItem } as never;
      const p = setup({ state: runState, runApi, proposals: pc as never });
      fireEvent.click(within(screen.getByTestId("inbox-row-c1")).getByRole("button", { name: /^Approve: / }));
      return { pc, runItem, p };
    };
    it("stale proposal: Approve runs the bucket's current steps for this email (user_approved, stable request id) and never calls pc.approve", async () => {
      const { pc, runItem, p } = await run("stale");
      await waitFor(() => expect(p.onDecision).toHaveBeenCalledWith("c1", "approve"));
      expect(runItem).toHaveBeenCalledExactlyOnceWith({ bucket_id: "b-client", revision: "r1", item_id: "c1", request_id: approveRequestId("b-client", "c1"), user_approved: true });
      expect(pc.approve).not.toHaveBeenCalled();
    });
    it("a pending proposal the host refuses as stale: Approve runs the bucket's current steps for this email", async () => {
      const { pc, runItem, p } = await run("pending", true);
      await waitFor(() => expect(p.onDecision).toHaveBeenCalledWith("c1", "approve"));
      expect(pc.approve).toHaveBeenCalledWith("sp1");
      expect(runItem).toHaveBeenCalledExactlyOnceWith({ bucket_id: "b-client", revision: "r1", item_id: "c1", request_id: approveRequestId("b-client", "c1"), user_approved: true });
    });
    it("pending proposal: Approve still goes through pc.approve", async () => {
      const { pc, runItem } = await run("pending");
      await waitFor(() => expect(pc.approve).toHaveBeenCalledWith("sp1"));
      expect(runItem).not.toHaveBeenCalled();
    });
  });
  describe("Retry on a failed or partial row", () => {
    const act = (kind: string, step_id: string) => ({ step_id, kind, tool: "Gmail", support: "enforced" as const, account: "a", destination: null, args: {}, args_hash: `h-${step_id}` });
    const retry = async (propState: "failed" | "partial", proposalRevision: string) => {
      const prop = makeProposal({ id: "sp1", item_id: "c1", bucket_id: "b-client", bucket_revision: proposalRevision, state: propState,
        actions: [act("unsubscribe", "s1"), act("archive", "s2")],
        results: propState === "partial"
          ? [{ step_id: "s1", claim_id: null, state: "failed", error: "No unsubscribe link in this email" }, { step_id: "s2", claim_id: "c", state: "executed" }]
          : [{ step_id: "s1", claim_id: null, state: "failed", error: "No unsubscribe link in this email" }, { step_id: "s2", claim_id: null, state: "skipped" }] });
      const pc = {
        sample: false, available: true, loading: false, retrying: false, loaded: true, proposals: [prop], history: [prop], pendingCount: 0,
        byItem: (id: string) => (id === "c1" ? prop : undefined), card: () => ({ busy: false, stale: false, polling: false }), batch: () => undefined,
        approve: vi.fn(async () => true), result: () => undefined, ignore: vi.fn(async () => true), notNow: vi.fn(async () => true), approveAll: vi.fn(async () => {}), undo: vi.fn(),
        reload: vi.fn(async () => {}),
      };
      const buckets = state.buckets.buckets.map(b => (b.id === "b-client" ? { ...b, steps: [{ id: "s1", kind: "unsubscribe" as const, label: "Unsubscribe" }, { id: "s2", kind: "archive" as const, label: "Archive" }] } : b));
      const runState = { ...state, sample: false, buckets: { ...state.buckets, buckets } };
      const runItem = vi.fn(async () => ({ proposal: { id: "p2", state: "executed", results: [{ step_id: "s1", state: "executed" }] } }));
      const runApi = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b-client", current_revision: "r-now" }] })), runItem } as never;
      const p = setup({ state: runState, runApi, proposals: pc as never });
      fireEvent.click(within(screen.getByTestId("inbox-row-c1")).getByRole("button", { name: /^Retry: / }));
      return { pc, runItem, p };
    };
    it("at an old bucket revision: Retry runs the bucket's current steps (runItem with user_approved) and never calls pc.approve", async () => {
      const { pc, runItem, p } = await retry("failed", "r-old");
      await waitFor(() => expect(p.onDecision).toHaveBeenCalledWith("c1", "approve"));
      expect(runItem).toHaveBeenCalledExactlyOnceWith({ bucket_id: "b-client", revision: "r-now", item_id: "c1", request_id: approveRequestId("b-client", "c1"), user_approved: true });
      expect(pc.approve).not.toHaveBeenCalled();
    });
    it("at the current revision: Retry goes through pc.approve (the host re-runs only the unfinished steps) and not runItem", async () => {
      const { pc, runItem } = await retry("partial", "r-now");
      await waitFor(() => expect(pc.approve).toHaveBeenCalledExactlyOnceWith("sp1"));
      expect(runItem).not.toHaveBeenCalled();
    });
    it("a partial row says what happened: Archived, and the exact unsubscribe reason", () => {
      const prop = makeProposal({ id: "sp1", item_id: "c1", bucket_id: "b-client", state: "partial", actions: [act("unsubscribe", "s1"), act("archive", "s2")],
        results: [{ step_id: "s1", claim_id: null, state: "failed", error: "No unsubscribe link in this email" }, { step_id: "s2", claim_id: "c", state: "executed" }] });
      const pc = { sample: false, available: true, loading: false, retrying: false, loaded: true, proposals: [prop], history: [prop], pendingCount: 0, byItem: (id: string) => (id === "c1" ? prop : undefined), card: () => ({ busy: false, stale: false, polling: false }), batch: () => undefined, approve: vi.fn(), result: () => undefined, ignore: vi.fn(), notNow: vi.fn(), approveAll: vi.fn(), undo: vi.fn(), reload: vi.fn(async () => {}) };
      setup({ proposals: pc as never });
      const text = within(screen.getByTestId("inbox-row-c1")).getByText(/^Archived · Unsubscribe failed/).textContent!;
      expect(text).toContain("Archived · Unsubscribe failed: No unsubscribe link in this email");
      expect(text).not.toContain("Done, some steps need you");
    });
  });
  it("Approve on one bucket shows only that bucket as loading; another bucket's Approve stays enabled and can run at the same time", async () => {
    const archiveBuckets = state.buckets.buckets.map(b => (b.id === "b-bug" ? { ...b, steps: [{ id: "s1", kind: "archive" as const, label: "Archive" }] } : b));
    const runState = { ...state, sample: false, buckets: { ...state.buckets, buckets: archiveBuckets } };
    const release: Array<() => void> = [];
    const runItem = vi.fn(() => new Promise(res => { release.push(() => res({ proposal: { id: "p", state: "done", results: [{ step_id: "s1", state: "done" }] } })); }));
    const runApi = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b-bug", current_revision: "r1" }] })), runItem } as never;
    const p = setup({ state: runState, runApi });
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const bug = screen.getByTestId("inbox-section-b-bug");
    const client = screen.getByTestId("inbox-section-b-client");
    fireEvent.click(within(bug).getByRole("button", { name: "Approve (2)" }));
    const bugBtn = await waitFor(() => { const b = bug.querySelector<HTMLButtonElement>("button.inb-approve")!; expect(b.getAttribute("aria-busy")).toBe("true"); return b; });
    expect(bugBtn.textContent).toContain("Approving 1 of 2");
    expect(bugBtn.disabled).toBe(true);
    // The other bucket is untouched: enabled, not loading, and it runs while bug reports is still working.
    const clientBtn = client.querySelector<HTMLButtonElement>("button.inb-approve")!;
    expect(clientBtn.disabled).toBe(false);
    expect(clientBtn.getAttribute("aria-busy")).toBeNull();
    fireEvent.click(clientBtn);
    await waitFor(() => expect(p.onDecision.mock.calls.map(c => c.join(":")).sort()).toEqual(["c1:approve", "c2:approve"]));
    // Both runs show their own progress line.
    await waitFor(() => expect(screen.getAllByTestId("bulk-progress").length).toBe(2));
    expect(bug.querySelector<HTMLButtonElement>("button.inb-approve")!.disabled).toBe(true);
    // Let the bug run finish.
    for (let n = 0; n < 2; n++) { await waitFor(() => expect(release.length).toBeGreaterThan(n)); release[n]!(); }
    await waitFor(() => expect(bug.querySelector<HTMLButtonElement>("button.inb-approve")!.getAttribute("aria-busy")).toBeNull());
  });
  it("Approve bucket decides only the open emails of that bucket, and shows progress", async () => {
    const p = setup();
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const bug = screen.getByTestId("inbox-section-b-bug");
    fireEvent.click(within(bug).getByRole("button", { name: "Approve (2)" }));
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toContain("Approved 2 of 2"));
    expect(p.onDecision.mock.calls.map(c => c.join(":")).sort()).toEqual(["g1:approve", "g2:approve"]);
    expect(within(screen.getByTestId("inbox-row-g1")).getByRole("img", { name: "Approved" })).toBeTruthy();
    expect(within(screen.getByTestId("inbox-row-g1")).queryByText("Approved")).toBeNull();
    expect(within(bug).getByRole("button", { name: "Approve (0)" }).hasAttribute("disabled")).toBe(true);
    // newsletters were all handled already: no section
    expect(screen.queryByTestId("inbox-section-b-news")).toBeNull();
  });

  it("section headers have no Skip bucket or Open bucket; the bucket name opens the side panel without collapsing", () => {
    const onEditBucketSide = vi.fn();
    setup({ onEditBucketSide });
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    expect(screen.queryByRole("button", { name: /Skip bucket/ })).toBeNull();
    expect(screen.queryByText(/Open bucket/)).toBeNull();
    const bug = screen.getByTestId("inbox-section-b-bug");
    const name = within(bug).getByRole("button", { name: "Edit bucket Bug reports" });
    expect(name.getAttribute("title")).toBe("Edit bucket");
    fireEvent.click(name);
    expect(onEditBucketSide).toHaveBeenCalledWith("b-bug");
    expect(within(bug).getAllByTestId(/^inbox-row-/).length).toBeGreaterThan(0); // not collapsed
    expect(within(screen.getByTestId("inbox-section-none")).queryByRole("button", { name: /^Edit bucket/ })).toBeNull();
    fireEvent.click(within(bug).getByRole("button", { name: "Collapse Bug reports" }));
    expect(within(bug).queryAllByTestId(/^inbox-row-/)).toHaveLength(0);
    expect(onEditBucketSide).toHaveBeenCalledTimes(1);
  });

  describe("bucket match chip", () => {
    const withConf = (): ScoutState => ({ ...state, items: { ...state.items, items: state.items.items.map(i =>
      i.id === "c1" ? { ...i, confidence: 0.92 } : i.id === "c2" ? { ...i, confidence: 0.75 } : i.id === "g1" ? { ...i, confidence: 0.4 }
      : i.id === "g2" ? { ...i, confidence: undefined } : i) },
      buckets: { ...state.buckets, buckets: state.buckets.buckets.map(b => (b.id === "b-news" ? { ...b, examples: { positive: ["h1"], negative: [] } } : b)) } });

    it("bucketed rows show a toned % chip instead of the date; manual rows show You or a dash; No bucket keeps the date", () => {
      render(<InflowInbox state={withConf()} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />);
      flatAllView();
      const chip = (id: string) => within(screen.getByTestId(`inbox-row-${id}`)).queryByTestId("match-chip");
      expect(chip("c1")!.textContent).toBe("92%");
      expect(chip("c1")!.getAttribute("data-tone")).toBe("high");
      expect(chip("c1")!.getAttribute("aria-label")).toBe("92% sure this belongs in Client requests");
      expect(chip("c2")!.getAttribute("data-tone")).toBe("mid");
      expect(chip("g1")!.getAttribute("data-tone")).toBe("low");
      expect(chip("g2")!.textContent).toBe("—");
      expect(chip("g2")!.getAttribute("title")).toBe("No confidence recorded");
      expect(within(screen.getByTestId("inbox-row-c1")).queryByText(/AM|PM|Nov/)).toBeNull();
      expect(chip("u1")).toBeNull();
      expect(screen.getByTestId("inbox-row-u1").querySelector(".inb-time")!.textContent).toMatch(/\S/);
    });

    it("grouped: rows are most sure first (You, descending, unknown last) with no hint; flat stays newest first", () => {
      render(<InflowInbox state={withConf()} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />);
      flatAllView();
      const flat = rowIds();
      fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
      const ids = (sec: string) => within(screen.getByTestId(sec)).getAllByTestId(/^inbox-row-/).map(r => r.getAttribute("data-testid")!.replace("inbox-row-", ""));
      expect(ids("inbox-section-b-bug")).toEqual(["g1", "g2"]);
      expect(ids("inbox-section-b-client")).toEqual(["c1", "c2"]); // 92%, then 75%
      expect(screen.queryByTestId("inbox-section-b-news")).toBeNull();
      expect(screen.queryByText("Least sure first")).toBeNull();
      fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
      expect(rowIds()).toEqual(flat);
    });

    it("the per-row bucket chip is hidden when grouped and shown when ungrouped", () => {
      render(<InflowInbox state={withConf()} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} onMoveItem={vi.fn(async () => undefined as string | undefined)} />);
      flatAllView();
      expect(within(screen.getByTestId("inbox-row-c1")).getByRole("button", { name: /Change bucket/ })).toBeTruthy();
      fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
      expect(within(screen.getByTestId("inbox-row-c1")).queryByRole("button", { name: /Change bucket/ })).toBeNull();
      expect(screen.queryAllByRole("button", { name: /Change bucket/ })).toHaveLength(0);
      fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
      expect(within(screen.getByTestId("inbox-row-c1")).getByRole("button", { name: /Change bucket/ })).toBeTruthy();
    });
  });

  it("rows without a proposed action show no decision buttons; rows with one name the action", () => {
    setup();
    const none = within(screen.getByTestId("inbox-row-u1"));
    expect(none.queryByRole("button", { name: /^Approve/ })).toBeNull();
    expect(none.queryByRole("button", { name: /^Skip/ })).toBeNull();
    expect(none.getByRole("button", { name: /Bucket: No bucket/ })).toBeTruthy();
    const row = within(screen.getByTestId("inbox-row-g2"));
    expect(row.getByRole("button", { name: "Approve: Review fix — Login loop on Safari" }).textContent).toBe("Review fix");
    expect(row.getByRole("button", { name: "Skip Login loop on Safari" })).toBeTruthy();
  });

  it("hover action button / Skip decide one row", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Approve: Review fix — Login loop on Safari" }));
    expect(p.onDecision).toHaveBeenCalledWith("g2", "approve");
    fireEvent.click(screen.getByRole("button", { name: "Skip Upload fails on large PDFs" }));
    expect(p.onDecision).toHaveBeenCalledWith("g1", "ignore");
    expect(screen.queryByRole("button", { name: /^Approve: .* — Login loop on Safari/ })).toBeNull();
  });

  it("selecting rows shows the pill; select all is tri-state; filtering drops hidden rows from the selection", () => {
    setup();
    expect(screen.queryByTestId("inbox-pill")).toBeNull();
    check("Subject u1"); check("Subject u2"); check("Subject u3");
    const pill = within(screen.getByTestId("inbox-pill"));
    expect(pill.getByText("3 selected")).toBeTruthy();
    for (const name of ["Assign to bucket", "Create bucket from these", "Clear selection"]) expect(pill.getByRole("button", { name })).toBeTruthy();
    expect(pill.getByRole("button", { name: "Approve (0)" }).hasAttribute("disabled")).toBe(true); // flat view only: none of these has a proposed action
    expect(pill.queryByRole("button", { name: /Skip/ })).toBeNull();
    for (const name of ["Assign to bucket", "Create bucket from these", "Approve (0)"]) expect(pill.getByRole("button", { name }).querySelector("svg[aria-hidden='true']")).toBeTruthy(); // every action carries an icon
    expect(pill.getByRole("button", { name: "Clear selection" }).querySelector("svg")).toBeTruthy();
    check("Login loop on Safari");
    expect(within(screen.getByTestId("inbox-pill")).getByRole("button", { name: "Approve (1)" })).toBeTruthy();
    check("Login loop on Safari");
    expect((screen.getByRole("checkbox", { name: "Select all emails" }) as HTMLInputElement).indeterminate).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "you@pa.example" }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    expect(screen.getByText("2 selected")).toBeTruthy(); // survives grouping (all no-bucket here)
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(screen.queryByTestId("inbox-pill")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all emails" }));
    expect(screen.getByText("2 selected")).toBeTruthy();
  });

  it("Assign to bucket moves every selected email (with its own old bucket) and names failures loudly", async () => {
    const onMoveItem = vi.fn(async (id: string) => (id === "u1" ? "disk full" : undefined));
    setup({ onMoveItem });
    check("Subject u1"); check("Login loop on Safari");
    fireEvent.click(screen.getByRole("button", { name: "Assign to bucket" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Assign to bucket" })).getByRole("button", { name: /Newsletters/ }));
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toContain("Moved 1 of 2 to Newsletters"));
    expect(onMoveItem).toHaveBeenCalledWith("u1", "", "b-news");
    expect(onMoveItem).toHaveBeenCalledWith("g2", "b-bug", "b-news");
    const note = screen.getByTestId("bulk-progress");
    expect(note.getAttribute("role")).toBe("alert");
    expect(note.textContent).toContain("1 failed: Subject u1");
    expect(within(screen.getByTestId("inbox-row-u1")).getByRole("alert").textContent).toContain("disk full");
  });

  it("Remove from bucket moves only the selected bucketed emails to No bucket, skips No-bucket ones, and says what happened", async () => {
    const props = { onOpenItem: vi.fn(), onDecision: vi.fn(), onFinish: vi.fn(), onCreateBucket: vi.fn(), onMoveItem: vi.fn(async () => undefined as string | undefined) };
    const p = props;
    const view = render(<InflowInbox state={state} now={NOW} check={testCheck} {...props} />);
    flatAllView();
    check("Subject u1"); check("Login loop on Safari");
    expect(screen.getByRole("button", { name: "Remove from bucket (1)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove from bucket (1)" }));
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toContain("Removed 1 from Bug reports. They're now examples of what Bug reports is not."));
    expect(p.onMoveItem).toHaveBeenCalledTimes(1);
    expect(p.onMoveItem).toHaveBeenCalledWith("g2", "b-bug", null);
    expect(screen.getByRole("checkbox", { name: "Select Login loop on Safari" }).hasAttribute("checked") || (screen.getByRole("checkbox", { name: "Select Login loop on Safari" }) as HTMLInputElement).checked).toBe(false);
    // The reducer would now have cleared g2's owner; mirror that so Undo sees it in No bucket.
    const moved: ScoutState = { ...state, items: { ...state.items, items: state.items.items.map(i => (i.id === "g2" ? { ...i, ownerBucketId: undefined } : i)) } };
    view.rerender(<InflowInbox state={moved} now={NOW} check={testCheck} {...props} />);
    fireEvent.click(within(screen.getByTestId("bulk-progress")).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(p.onMoveItem).toHaveBeenCalledWith("g2", "", "b-bug", [{ bucketId: "b-bug", was: "none" }]));
  });

  it("Remove from bucket is absent when no selected email has a bucket, and names failures loudly", async () => {
    const onMoveItem = vi.fn(async () => "disk full" as string | undefined);
    setup({ onMoveItem });
    check("Subject u1");
    expect(screen.queryByRole("button", { name: /Remove from bucket/ })).toBeNull();
    check("Login loop on Safari");
    fireEvent.click(screen.getByRole("button", { name: "Remove from bucket (1)" }));
    await waitFor(() => expect(screen.getByTestId("bulk-progress").getAttribute("role")).toBe("alert"));
    expect(screen.getByTestId("bulk-progress").textContent).toContain("1 failed: Login loop on Safari");
    expect(within(screen.getByTestId("inbox-row-g2")).getByRole("alert").textContent).toContain("disk full");
  });

  it("grouped: the section header offers 'Remove N from <bucket>' for that section's selected rows only", async () => {
    const p = setup();
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    check("Login loop on Safari");
    const bug = screen.getByTestId("inbox-section-b-bug");
    expect(within(screen.getByTestId("inbox-section-b-client")).queryByRole("button", { name: /^Remove/ })).toBeNull();
    expect(within(screen.getByTestId("inbox-section-none")).queryByRole("button", { name: /^Remove/ })).toBeNull();
    fireEvent.click(within(bug).getByRole("button", { name: /^Remove \(1\)/ }));
    await waitFor(() => expect(p.onMoveItem).toHaveBeenCalledWith("g2", "b-bug", null));
    expect(p.onMoveItem).toHaveBeenCalledTimes(1);
  });

  it("the bucket Approve is the green success button; the row hover action and Skip stay secondary", () => {
    setup();
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const bug = screen.getByTestId("inbox-section-b-bug");
    expect(within(bug).getByRole("button", { name: /^Approve \(/ }).classList.contains("inb-approve")).toBe(true);
    expect(screen.getByRole("button", { name: "Finish inflow" }).getAttribute("data-variant")).toBe("default");
    for (const b of within(bug).getAllByRole("button", { name: /^Approve: / })) expect(b.getAttribute("data-variant")).toBe("outline");
  });

  describe("open bucket", () => {
    const row = (id: string) => within(screen.getByTestId(`inbox-row-${id}`));
    it("a bucketed row has an Open bucket button that opens that bucket without selecting or opening the row", () => {
      const onOpenBucket = vi.fn();
      const p = setup({ onOpenBucket });
      const btn = row("c1").getByRole("button", { name: "Open bucket Client requests" });
      expect(btn.getAttribute("title")).toBe("Open bucket Client requests");
      fireEvent.click(btn);
      expect(onOpenBucket).toHaveBeenCalledWith("b-client");
      expect(p.onOpenItem).not.toHaveBeenCalled();
      expect((row("c1").getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    });
    it("an unbucketed row has no Open bucket button or menu item", async () => {
      setup({ onOpenBucket: vi.fn() });
      expect(row("u1").queryByRole("button", { name: /Open bucket/ })).toBeNull();
      fireEvent.keyDown(row("u1").getByRole("button", { name: /Change bucket/ }), { key: "Enter" });
      await screen.findByRole("menuitem", { name: "Bug reports" });
      expect(screen.queryByRole("menuitem", { name: "Open bucket" })).toBeNull();
    });
    it("the chip dropdown has an Open bucket item for the row's bucket", async () => {
      const onOpenBucket = vi.fn();
      const p = setup({ onOpenBucket });
      fireEvent.keyDown(row("c1").getByRole("button", { name: /Change bucket/ }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Open bucket" }));
      expect(onOpenBucket).toHaveBeenCalledWith("b-client");
      expect(p.onMoveItem).not.toHaveBeenCalled();
    });
    it("is absent without an onOpenBucket handler", () => {
      setup();
      expect(screen.queryByRole("button", { name: /^Open bucket/ })).toBeNull();
    });
  });

  it("the bucket chip reassigns one email, including to No bucket", async () => {
    const p = setup();
    fireEvent.keyDown(within(screen.getByTestId("inbox-row-c1")).getByRole("button", { name: /Change bucket/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Bug reports" }));
    await waitFor(() => expect(p.onMoveItem).toHaveBeenCalledWith("c1", "b-client", "b-bug"));
    fireEvent.keyDown(within(screen.getByTestId("inbox-row-g1")).getByRole("button", { name: /Change bucket/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "No bucket" }));
    await waitFor(() => expect(p.onMoveItem).toHaveBeenCalledWith("g1", "b-bug", null));
  });

  it("the picker searches when there are more than 8 buckets", () => {
    const extra = Array.from({ length: 8 }, (_, i) => ({ ...state.buckets.buckets[0]!, id: `x${i}`, name: `Extra ${i}`, code: `X${i}`, priority: 10 + i }));
    const big: ScoutState = { ...state, buckets: { ...state.buckets, buckets: [...state.buckets.buckets, ...extra] } };
    setup({ state: big });
    check("Subject u1");
    fireEvent.click(screen.getByRole("button", { name: "Assign to bucket" }));
    const d = within(screen.getByRole("dialog", { name: "Assign to bucket" }));
    fireEvent.change(d.getByRole("textbox", { name: "Search buckets" }), { target: { value: "extra 3" } });
    expect(d.getAllByRole("button").map(b => b.textContent)).toEqual(["X3Extra 3", "No bucket"]);
  });

  it("Create bucket from these passes the selected emails in list order", () => {
    const p = setup();
    check("Subject u3"); check("Subject u2");
    fireEvent.click(screen.getByRole("button", { name: "Create bucket from these" }));
    expect(p.onCreateBucket).toHaveBeenCalledTimes(1);
    expect(p.onCreateBucket.mock.calls[0]![0].map((i: Item) => i.id)).toEqual(["u2", "u3"]);
  });

  it("a selection spanning two inboxes disables Create bucket and Assign to bucket and says why", () => {
    const p = setup();
    check("Subject u1"); check("Subject u2"); // u1 is Gmail · LiveCase, u2 is the PA inbox
    expect(screen.getByTestId("pill-multi-inbox").textContent).toBe("Select emails from one inbox");
    const create = screen.getByRole("button", { name: "Create bucket from these" }) as HTMLButtonElement;
    const assign = screen.getByRole("button", { name: "Assign to bucket" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true); expect(assign.disabled).toBe(true);
    expect(create.title).toBe("Select emails from one inbox");
    fireEvent.click(create);
    expect(p.onCreateBucket).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Assign to bucket" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Subject u1" })); // back to one inbox
    expect(screen.queryByTestId("pill-multi-inbox")).toBeNull();
    expect((screen.getByRole("button", { name: "Create bucket from these" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("phone: the avatar checkbox selects, the selection bar and action bar render, touch Approve/Skip on rows stay reachable", () => {
    setup();
    const row = within(screen.getByTestId("inbox-row-u1"));
    expect(row.getByText("S")).toBeTruthy(); // initial of "Sender u1"
    expect(screen.queryByText("Exit selection", { selector: "button" })).toBeNull();
    fireEvent.click(row.getByRole("checkbox", { name: "Select Subject u1" })); // sits over the avatar
    expect(screen.getByTestId("inflow-inbox").hasAttribute("data-selecting")).toBe(true);
    expect(screen.getByRole("button", { name: "Exit selection" })).toBeTruthy();
    expect(screen.getByLabelText("1 selected").textContent).toBe("1");
    const bar = within(screen.getByTestId("inbox-pill"));
    for (const name of ["Assign to bucket", "Create bucket from these", "Approve (0)"]) expect(bar.getByRole("button", { name })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByLabelText("10 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Exit selection" }));
    expect(screen.queryByTestId("inbox-pill")).toBeNull();
    expect(screen.getByRole("button", { name: "Approve: Review fix — Login loop on Safari" })).toBeTruthy(); // per-row buttons are always in the DOM
  });

  it("phone: the bucket picker opens with a scrim that closes it", () => {
    setup();
    check("Subject u1");
    fireEvent.click(screen.getByRole("button", { name: "Assign to bucket" }));
    expect(screen.getByRole("dialog", { name: "Assign to bucket" })).toBeTruthy();
    fireEvent.click(document.querySelector(".inb-scrim")!);
    expect(screen.queryByRole("dialog", { name: "Assign to bucket" })).toBeNull();
  });

  it("a No-bucket item with a myCall shows no decision buttons, tag or bulk-approve count", () => {
    const st: ScoutState = { ...state, items: { ...state.items, items: [...state.items.items, mail("n1", { title: "Your trade confirmations are available", from: { name: "Robinhood", email: "no-reply@robinhood.com" },
      status: "new", myCall: { kind: "custom", label: "Archive", summary: "Looks like a notification." } })] } };
    setup({ state: st });
    const row = within(screen.getByTestId("inbox-row-n1"));
    expect(row.queryByRole("button", { name: /^Approve/ })).toBeNull();
    expect(row.queryByRole("button", { name: /^Skip/ })).toBeNull();
    expect(row.queryByTestId("action-tag")).toBeNull();
    check("Your trade confirmations are available");
    expect(within(screen.getByTestId("inbox-pill")).getByRole("button", { name: "Approve (0)" })).toBeTruthy();
  });

  it("a bucket item whose myCall is the bare 'Approve' gets no decision buttons", () => {
    const items: Item[] = state.items.items.map(i => (i.id === "g2" ? { ...i, myCall: { kind: "custom" as const, label: "Approve", summary: "x" } } : i));
    setup({ state: { ...state, items: { ...state.items, items } } });
    expect(within(screen.getByTestId("inbox-row-g2")).queryByRole("button", { name: /^Approve/ })).toBeNull();
  });

  describe("search", () => {
    const rb = (id: string, over: Partial<Item> = {}) => mail(id, { receivedAt: NOW - 1000, ...over });
    const sst: ScoutState = { ...state, items: { ...state.items, items: [...state.items.items,
      rb("x1", { title: "Your trade confirmations are available", from: { name: "Robinhood", email: "no-reply@robinhood.com" }, preview: "Review your trades" }),
      rb("x2", { title: "Weekly digest", from: { name: "Robinhood", email: "digest@robinhood.com" }, preview: "Markets recap" })] } };
    const box = () => screen.getByRole("textbox", { name: "Search mail" }) as HTMLInputElement;
    const total = 12; // 10 listed fixture rows (handled ones are not) + x1, x2
    const type = (v: string) => fireEvent.change(box(), { target: { value: v } });

    it("narrows live by sender, by subject, and tolerates a typo", () => {
      setup({ state: sst });
      type("robinhood");
      expect(rowIds().sort()).toEqual(["x1", "x2"]);
      type("robinhod");
      expect(rowIds().sort()).toEqual(["x1", "x2"]);
      type("trade confirmations");
      expect(rowIds()).toEqual(["x1"]);
      type("Login loop");
      expect(rowIds()).toEqual(["g2"]);
    });

    it("keeps newest-first order among matches and highlights the match", () => {
      setup({ state: sst });
      type("robinhood");
      expect(rowIds()).toEqual(["x1", "x2"]);
      expect(within(screen.getByTestId("inbox-row-x1")).getAllByText(/robinhood/i, { selector: "mark" }).length).toBeGreaterThan(0);
    });

    it("the count reads 'x of y' while searching and the plain count otherwise", () => {
      setup({ state: sst });
      type("robinhood");
      expect(screen.getByTestId("inbox-count").textContent).toBe(`2 of ${total}`);
      type("");
      expect(screen.getByTestId("inbox-count").textContent).toBe(`${total} emails`);
      type("r"); // below the minimum: everything stays
      expect(rowIds()).toHaveLength(total);
    });

    it("grouped view drops sections without matches", () => {
      setup({ state: sst });
      fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
      type("Login loop");
      expect(screen.getAllByTestId(/^inbox-section-/).map(s => s.getAttribute("data-testid"))).toEqual(["inbox-section-b-bug"]);
      type("robinhood");
      expect(screen.getAllByTestId(/^inbox-section-/).map(s => s.getAttribute("data-testid"))).toEqual(["inbox-section-none"]);
    });

    it("select all selects only the matches, and hidden rows leave the selection", () => {
      setup({ state: sst });
      check("Weekly digest"); check("Subject u1");
      type("robinhood");
      expect(screen.getByText("1 selected")).toBeTruthy(); // u1 is hidden, so it dropped out
      fireEvent.click(screen.getByRole("checkbox", { name: "Select all emails" }));
      expect(screen.getByText("2 selected")).toBeTruthy();
      type("");
      expect(screen.getByText("2 selected")).toBeTruthy();
    });

    it("Escape and the clear button empty the field", () => {
      setup({ state: sst });
      type("robinhood");
      fireEvent.keyDown(box(), { key: "Escape" });
      expect(box().value).toBe("");
      expect(rowIds()).toHaveLength(total);
      type("robinhood");
      fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
      expect(box().value).toBe("");
      expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
    });

    it("shows an empty state with a Clear search button", () => {
      setup({ state: sst });
      type("zzzzqq");
      expect(screen.getByTestId("inbox-no-match").textContent).toContain("No emails match “zzzzqq”");
      expect(screen.queryAllByTestId(/^inbox-row-/)).toHaveLength(0);
      fireEvent.click(within(screen.getByTestId("inbox-no-match")).getByRole("button", { name: "Clear search" }));
      expect(rowIds()).toHaveLength(total);
    });

    it("/ focuses the search unless an input has focus", () => {
      setup({ state: sst });
      fireEvent.keyDown(document.body, { key: "/" });
      expect(document.activeElement).toBe(box());
    });
  });

  it("Finish inflow calls the finish handler", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Finish inflow" }));
    expect(p.onFinish).toHaveBeenCalled();
  });
});

describe("InflowInbox: confirming bucketed rows without a proposal", () => {
  const rh: Bucket = { id: "b-rh", name: "Robinhood", code: "RH", workspaceId: null, enabled: true, priority: 4, trigger: "new_message", sourceIds: ["s-gmail-lc"], conditions: { match: "all", rules: [] },
    steps: [{ id: "st1", order: 1, kind: "label", label: "Label", enabled: true } as never], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, examples: { positive: ["r1", "r2", "r3", "r4"], negative: [] } };
  const robin = (n: number): Item => mail(`r${n}`, { title: `Robinhood confirmation ${n}`, status: "to_check", ownerBucketId: "b-rh", from: { name: "Robinhood", email: "no-reply@robinhood.com" } });
  const st: ScoutState = { ...state, buckets: { ...state.buckets, buckets: [...state.buckets.buckets, rh] }, items: { ...state.items, items: [...state.items.items, robin(1), robin(2), robin(3), robin(4)] } };

  it("Approve counts and confirms every selected open row in a bucket even with no Scout proposal (status 'You')", async () => {
    const p = setup({ state: st });
    for (const n of [1, 2, 3, 4]) {
      expect(within(screen.getByTestId(`inbox-row-r${n}`)).getByTestId("match-chip").textContent).toBe("You");
      check(`Robinhood confirmation ${n}`);
    }
    const pill = within(screen.getByTestId("inbox-pill"));
    expect(pill.getByText("4 selected")).toBeTruthy();
    const approve = pill.getByRole("button", { name: "Approve (4)" });
    expect(approve.hasAttribute("disabled")).toBe(false);
    fireEvent.click(approve);
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toContain("Approved 4 of 4"));
    expect(p.onDecision.mock.calls.map(c => c.join(":")).sort()).toEqual(["r1:approve", "r2:approve", "r3:approve", "r4:approve"]);
  });

  it("counts only the rows it will act on: unbucketed mail without a proposal and waiting rows are left out", () => {
    setup({ state: st });
    check("Robinhood confirmation 1"); check("Subject u1"); check("Quote follow-up");
    expect(within(screen.getByTestId("inbox-pill")).getByRole("button", { name: "Approve (1)" })).toBeTruthy();
    expect(within(screen.getByTestId("inbox-pill")).queryByRole("button", { name: /Skip/ })).toBeNull();
  });

  it("the bucket header 'Approve (N)' counts and confirms the bucket's open rows", async () => {
    const p = setup({ state: st });
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const sec = within(screen.getByTestId("inbox-section-b-rh"));
    fireEvent.click(sec.getByRole("button", { name: "Approve (4)" }));
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toContain("Approved 4 of 4"));
    expect(p.onDecision).toHaveBeenCalledTimes(4);
  });
});

describe("InflowInbox: checkbox hit area", () => {
  it("clicking the left cell (not just the box) toggles selection and never opens the email", () => {
    const p = setup();
    const cell = within(screen.getByTestId("inbox-row-c1")).getByTestId("check-cell");
    fireEvent.click(cell);
    expect(p.onOpenItem).not.toHaveBeenCalled();
    expect((screen.getByRole("checkbox", { name: "Select Steven Hyde wants pilot pricing" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(cell);
    expect((screen.getByRole("checkbox", { name: "Select Steven Hyde wants pilot pricing" }) as HTMLInputElement).checked).toBe(false);
    expect(p.onOpenItem).not.toHaveBeenCalled();
  });
  it("the box itself still toggles once (no double toggle) and the top select-all and bucket header cells work", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Subject u1" }));
    expect((screen.getByRole("checkbox", { name: "Select Subject u1" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Subject u1" }));
    fireEvent.click(screen.getAllByTestId("check-cell")[0]!); // top select-all cell
    expect(screen.getByText("10 selected")).toBeTruthy();
    fireEvent.click(screen.getAllByTestId("check-cell")[0]!);
    expect(screen.queryByTestId("inbox-pill")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const head = within(screen.getByTestId("inbox-section-b-bug"));
    fireEvent.click(head.getAllByTestId("check-cell")[0]!);
    expect(screen.getByRole("checkbox", { name: "Select all in Bug reports" })).toHaveProperty("checked", true);
    expect(screen.getByTestId("inbox-pill")).toBeTruthy(); // bucketed rows get the pill too (the header keeps Remove / Approve)
    expect(p.onOpenItem).not.toHaveBeenCalled();
  });
});

describe("InflowInbox: Bucket mode group", () => {
  const row = (id: string, over: Partial<AutoBucketState> = {}): AutoBucketState => ({ bucket_id: id, name: id, mode: "training", revision: "r1", current_revision: "r1", enforcement: "enforced", paused: false, warnings: [], account: null, project: null, open_issues: 0, pending_proposals: 0, ...over });
  const mkAuto = (rows: AutoBucketState[], over: Partial<ScoutAuto> = {}): ScoutAuto => ({ loaded: true, buckets: Object.fromEntries(rows.map(r => [r.bucket_id, r])), canActivate: true,
    refresh: vi.fn(async () => {}), activate: vi.fn(async () => ({ ok: true as const, text: "Rule set" })), pause: vi.fn(async () => ({ ok: true as const, text: "Paused" })), ...over });
  // Only Gmail sources can be enforced; the shared fixture's buckets have no sources, which Automatic refuses.
  const withSources: ScoutState = { ...state, sample: false, items: { ...state.items, items: [...state.items.items, mail("n1", { ownerBucketId: "b-news", status: "to_check" })] }, buckets: { ...state.buckets, buckets: state.buckets.buckets.map(b => ({ ...b, sourceIds: ["s-gmail-lc"] })) } };
  const grouped = (auto: ScoutAuto | undefined, st: ScoutState = withSources) => { const p = setup({ state: st, auto }); fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" })); return p; };
  const grp = (key: string) => within(within(screen.getByTestId(`inbox-section-${key}`)).getByRole("radiogroup", { name: "Bucket mode" }));
  const seg = (key: string, label: string) => grp(key).getByRole("radio", { name: label }) as HTMLButtonElement;

  it("renders the real mode checked for Baby monitor and Automatic groups, with the shared icons and no old pill or Auto-approve switch", () => {
    grouped(mkAuto([row("b-bug"), row("b-client", { mode: "automatic" }), row("b-news")]));
    expect(seg("b-bug", "Baby monitor").getAttribute("aria-checked")).toBe("true");
    expect(seg("b-bug", "Baby monitor").className).toContain("inb-mode-training");
    expect(seg("b-bug", "Off").getAttribute("aria-checked")).toBe("false");
    expect(seg("b-client", "Automatic").getAttribute("aria-checked")).toBe("true");
    expect(seg("b-client", "Automatic").className).toContain("inb-mode-automatic");
    expect(seg("b-news", "Baby monitor").getAttribute("aria-checked")).toBe("true");
    expect(seg("b-news", "Off").querySelector("svg")?.getAttribute("class")).toContain("lucide-power");
    expect(seg("b-news", "Baby monitor").querySelector("svg")?.getAttribute("class")).toContain("lucide-baby");
    expect(seg("b-news", "Automatic").querySelector("svg")?.getAttribute("class")).toContain("lucide-bot");
    expect(screen.queryByRole("switch", { name: /^Auto-approve/ })).toBeNull();
    expect(screen.queryByText("Auto-approve")).toBeNull();
    expect(within(screen.getByTestId("inbox-section-b-client")).queryByText("Automatic")).toBeNull();
    expect(within(screen.getByTestId("inbox-section-none")).queryByRole("radiogroup")).toBeNull();
  });

  it("an Off bucket is still a group (same bucket the row chip shows), with its mode control on Off", () => {
    grouped(mkAuto([row("b-bug"), row("b-client", { mode: "automatic" }), row("b-news", { mode: "draft" })]));
    const sec = within(screen.getByTestId("inbox-section-b-news"));
    expect(sec.getByTestId("inbox-row-n1")).toBeTruthy();
    expect(seg("b-news", "Off").getAttribute("aria-checked")).toBe("true");
    expect(within(screen.getByTestId("inbox-section-none")).queryByTestId("inbox-row-n1")).toBeNull();
  });

  it("a bucket missing from a loaded auto state shows Mode unknown (not Off) and logs scout.inflow.mode_missing", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    grouped(mkAuto([row("b-bug")]));
    const sec = within(screen.getByTestId("inbox-section-b-news"));
    expect(sec.getByTestId("mode-state").textContent).toBe("Mode unknown");
    expect(sec.getByTestId("mode-group").getAttribute("data-view")).toBe("unknown");
    for (const l of ["Off", "Baby monitor", "Automatic"]) { expect(seg("b-news", l).getAttribute("aria-checked")).toBe("false"); expect(seg("b-news", l).disabled).toBe(true); }
    expect(err.mock.calls.filter(c => c[0] === "scout.inflow.mode_missing").map(c => c[1])).toContainEqual({ bucketId: "b-news" });
    err.mockRestore();
  });

  it("while the auto state loads or failed to load, the control shows that, not Off", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    grouped(mkAuto([], { loaded: false, canActivate: false }));
    expect(within(screen.getByTestId("inbox-section-b-news")).getByTestId("mode-state").textContent).toBe("Checking mode\u2026");
    expect(seg("b-news", "Off").getAttribute("aria-checked")).toBe("false");
    cleanup();
    grouped(mkAuto([], { loaded: true, canActivate: false, error: "host down" }));
    expect(within(screen.getByTestId("inbox-section-b-news")).getByTestId("mode-state").textContent).toBe("Mode unavailable");
    expect(seg("b-news", "Off").getAttribute("aria-checked")).toBe("false");
    expect(err.mock.calls.some(c => c[0] === "scout.inflow.mode_missing")).toBe(false);
    err.mockRestore();
  });

  it("a paused bucket stays a group with the paused state visible", () => {
    grouped(mkAuto([row("b-bug"), row("b-news", { paused: true })]));
    expect(within(screen.getByTestId("inbox-section-b-news")).getByRole("img", { name: "Paused" })).toBeTruthy();
    expect(seg("b-news", "Baby monitor").getAttribute("aria-checked")).toBe("true");
    expect(within(screen.getByTestId("inbox-section-b-bug")).queryByRole("img", { name: "Paused" })).toBeNull();
  });

  it("switches mode through auto.activate for each segment", async () => {
    const auto = mkAuto([row("b-bug"), row("b-client", { mode: "automatic" })]);
    grouped(auto);
    fireEvent.click(seg("b-bug", "Automatic"));
    await waitFor(() => expect(auto.activate).toHaveBeenCalledWith("b-bug", "automatic"));
    await waitFor(() => expect(screen.getByTestId("mode-note-b-bug").textContent).toContain("approves on its own"));
    fireEvent.click(seg("b-client", "Baby monitor"));
    await waitFor(() => expect(auto.activate).toHaveBeenCalledWith("b-client", "training"));
    fireEvent.click(seg("b-client", "Off"));
    await waitFor(() => expect(auto.activate).toHaveBeenCalledWith("b-client", "draft"));
  });

  it("shows the host's refusal loudly and keeps the persisted mode selected", async () => {
    const auto = mkAuto([row("b-bug")], { activate: vi.fn(async () => ({ ok: false as const, message: "Revision changed" })) });
    grouped(auto);
    fireEvent.click(seg("b-bug", "Automatic"));
    const note = await screen.findByTestId("mode-note-b-bug");
    expect(note.getAttribute("role")).toBe("alert");
    expect(note.textContent).toContain("Revision changed");
    expect(seg("b-bug", "Baby monitor").getAttribute("aria-checked")).toBe("true");
    expect(seg("b-bug", "Automatic").getAttribute("aria-checked")).toBe("false");
  });

  it("an unbound bucket (no inbox) owns nothing: its emails group under No bucket and it gets no mode group", () => {
    const noSources: ScoutState = { ...withSources, buckets: { ...withSources.buckets, buckets: withSources.buckets.buckets.map(b => (b.id === "b-news" ? { ...b, sourceIds: [] } : b)) } };
    grouped(mkAuto([row("b-news"), row("b-client")]), noSources);
    expect(screen.queryByTestId("inbox-section-b-news")).toBeNull();
    expect(within(screen.getByTestId("inbox-section-none")).getByTestId("inbox-row-n1")).toBeTruthy();
    expect(seg("b-client", "Automatic").disabled).toBe(false);
  });

  it("disables every segment on sample data and renders no group without host automation", () => {
    grouped(mkAuto([row("b-bug")]), { ...withSources, sample: true });
    for (const l of ["Off", "Baby monitor", "Automatic"]) expect(seg("b-bug", l).disabled).toBe(true);
    cleanup();
    grouped(undefined);
    expect(screen.queryByRole("radiogroup", { name: "Bucket mode" })).toBeNull();
  });
});

describe("InflowInbox: rows already finished before this visit", () => {
  const dec = (itemId: string) => ({ itemId, action: "approve" as const, at: NOW });
  const mk = (): ScoutState => ({ ...state, items: { ...state.items, items: [...state.items.items,
    mail("f1", { status: "done" }), mail("f2", { status: "handled" }), mail("f3", { status: "ignored" }), mail("f4"), mail("f5")] } });

  it("does not list done, handled, ignored or already-decided items on mount, but lists undecided new ones", () => {
    setup({ state: mk(), check: { ...testCheck, decisions: [dec("f4")] } });
    const ids = rowIds();
    for (const id of ["f1", "f2", "f3", "f4"]) expect(ids).not.toContain(id);
    expect(ids).toContain("f5");
    expect(ids).toContain("u1");
  });

  it("an approved row stays in place, grayed, for the rest of the visit, and is gone after a remount", () => {
    const st = mk();
    const { unmount, rerender } = render(<InflowInbox state={st} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />);
    flatAllView();
    fireEvent.click(screen.getByRole("button", { name: "Approve: Review fix — Login loop on Safari" }));
    expect(screen.getByTestId("inbox-row-g2").hasAttribute("data-done")).toBe(true);
    // The decision lands in the check; the mounted view keeps the row.
    const decided = { ...testCheck, decisions: [dec("g2")] };
    rerender(<InflowInbox state={st} now={NOW} check={decided} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />);
    expect(screen.getByTestId("inbox-row-g2").hasAttribute("data-done")).toBe(true);
    unmount();
    render(<InflowInbox state={st} now={NOW} check={decided} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />);
    flatAllView();
    expect(screen.queryByTestId("inbox-row-g2")).toBeNull();
    expect(screen.getByTestId("inbox-row-g1")).toBeTruthy();
  });

  it("mail that arrives already finished mid-visit is not appended; new open mail is", () => {
    const st = mk();
    const { rerender } = render(<InflowInbox state={st} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />);
    flatAllView();
    const more: ScoutState = { ...st, items: { ...st.items, items: [...st.items.items, mail("n1"), mail("n2", { status: "handled" })] } };
    rerender(<InflowInbox state={more} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />);
    expect(rowIds()).toContain("n1");
    expect(rowIds()).not.toContain("n2");
  });
});

describe("Overview: one inflow button", () => {
  it("shows a single Inflow segment with the count that opens the inbox view; no second inflow entry", () => {
    const onOpenInflow = vi.fn();
    render(<Overview state={makeTestState()} now={TEST_NOW} onOpenItem={vi.fn()} onSeeWrapUp={vi.fn()} onRunInflowNow={vi.fn()} onOpenInflow={onOpenInflow} />);
    expect(screen.getAllByRole("button", { name: /^Inflow/ })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Open inflow/ })).toBeNull();
    expect(screen.queryByTestId("open-inflow-inbox")).toBeNull();
    expect(screen.getByTestId("open-inflow").textContent).toMatch(/^Inflow\d+$/);
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(onOpenInflow).toHaveBeenCalledTimes(1);
  });
});

describe("InflowInbox: show-and-tell defaults and the bottom bar", () => {
  const mount = (over: Partial<Parameters<typeof InflowInbox>[0]> = {}) => {
    const p = { onOpenItem: vi.fn(), onDecision: vi.fn(), onFinish: vi.fn(), onCreateBucket: vi.fn(), onMoveItem: vi.fn(async () => undefined as string | undefined) };
    render(<Scoped state={over.state ?? state}><InflowInbox state={state} now={NOW} check={testCheck} {...p} {...over} /></Scoped>);
    return p;
  };

  it("opens on All inboxes (the shared filter's default), grouped by bucket; picking an inbox narrows the list", () => {
    mount();
    const group = screen.getByRole("radiogroup", { name: "Inbox" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map(r => r.getAttribute("aria-label"))).toEqual(["All inboxes", "you@livecase.example", "you@pa.example"]);
    expect(radios.map(r => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(rowIds()).toContain("u2");
    expect((screen.getByRole("switch", { name: "Group by bucket" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getAllByTestId(/^inbox-section-/).length).toBeGreaterThan(1);
    fireEvent.click(within(group).getByRole("radio", { name: "you@livecase.example" }));
    expect(rowIds()).not.toContain("u2"); // the second account's mail is not shown
    expect(screen.queryByRole("combobox", { name: "Inbox" })).toBeNull();
  });

  it("shows no inbox toggle with a single account", () => {
    const one: ScoutState = { ...state, items: { ...state.items, sources: state.items.sources.filter(s => s.id !== "s-gmail-pa") } };
    mount({ state: one });
    expect(screen.queryByRole("radiogroup", { name: "Inbox" })).toBeNull();
  });

  it("each inbox button carries the inbox's short name", () => {
    mount();
    const names = within(screen.getByRole("radiogroup", { name: "Inbox" })).getAllByRole("radio").slice(1).map(r => r.textContent);
    expect(names).toEqual(["you@livecase.example", "you@pa.example"]);
  });

  it("bucket header buttons do not repeat the bucket name", () => {
    mount();
    check("Login loop on Safari");
    const bug = within(screen.getByTestId("inbox-section-b-bug"));
    expect(bug.getByRole("button", { name: "Remove (1)" }).textContent).toBe("Remove (1)");
    expect(bug.getByRole("button", { name: /^Approve \(\d+\)$/ }).textContent).toMatch(/^Approve \(\d+\)$/);
    expect(bug.queryByText(/Approve bucket/)).toBeNull();
  });

  it("selecting only bucketed rows still shows the bottom bar", () => {
    mount();
    check("Login loop on Safari"); check("Steven Hyde wants pilot pricing");
    expect(within(screen.getByTestId("inbox-pill")).getByText("2 selected")).toBeTruthy();
  });

  it("a mixed selection shows the bar for every selected row, with no Skip, Remove or Approve in grouped mode", async () => {
    const p = mount();
    check("Subject u1"); check("Login loop on Safari");
    const pill = within(screen.getByTestId("inbox-pill"));
    expect(pill.getByText("2 selected")).toBeTruthy();
    expect(pill.queryByText(/Skip|Approve|Remove/)).toBeNull();
    fireEvent.click(pill.getByRole("button", { name: "Create bucket from these" }));
    expect(p.onCreateBucket.mock.calls[0]![0]).toHaveLength(2);
    fireEvent.click(pill.getByRole("button", { name: "Assign to bucket" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Assign to bucket" })).getByRole("button", { name: /Newsletters/ }));
    await waitFor(() => expect(p.onMoveItem).toHaveBeenCalledWith("u1", "", "b-news"));
    expect(p.onMoveItem).toHaveBeenCalledTimes(2); // the bucketed row moves too
  });

  it("bar buttons have tooltips text as aria-label; an approved row shows a check, not the word", () => {
    mount();
    check("Subject u1");
    const pill = within(screen.getByTestId("inbox-pill"));
    for (const name of ["Assign to bucket", "Create bucket from these", "Mark as read", "Mark as read and archive", "Archive"]) expect(pill.getByRole("button", { name }).textContent).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    // approving a bucketed row marks it with the check
    fireEvent.click(screen.getByRole("button", { name: "Approve: Review fix — Login loop on Safari" }));
    const row = within(screen.getByTestId("inbox-row-g2"));
    expect(row.getByRole("img", { name: "Approved" })).toBeTruthy();
    expect(row.queryByText("Approved")).toBeNull();
  });
});

describe("InflowInbox: Archive in the bottom bar", () => {
  const gm = (id: string, ext: string, sourceId: string) => mail(id, { externalId: ext, sourceId });
  const st: ScoutState = { ...testState, items: { ...testState.items, items: [...testState.items.items, gm("u1", "18f0a1", "s-gmail-lc"), gm("u2", "18f0b2", "s-gmail-pa"), gm("u3", "18f0c3", "s-gmail-pa")] } };
  const mountAll = (archive: ArchiveMail) => setup({ state: st, archiveMail: archive });

  it("is present by accessible name for bucketed and no-bucket rows alike", () => {
    mountAll(vi.fn(async () => ({})));
    check("Login loop on Safari");
    expect(within(screen.getByTestId("inbox-pill")).getByRole("button", { name: "Archive" })).toBeTruthy();
    check("Subject u1");
    expect(within(screen.getByTestId("inbox-pill")).getByRole("button", { name: "Archive" })).toBeTruthy();
  });

  it("Group by bucket: ticking a row inside a bucket shows the pill, and Archive archives it through the same path and removes the row", async () => {
    const archive = vi.fn(async () => ({}));
    const bucketed = { ...st, items: { ...st.items, items: st.items.items.map(i => i.id === "c1" ? { ...i, externalId: "18f0c1", sourceId: "s-gmail-lc" } : i) } };
    setup({ state: bucketed, archiveMail: archive });
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    expect(screen.getByTestId("inbox-section-b-client").contains(screen.getByTestId("inbox-row-c1"))).toBe(true);
    check("Steven Hyde wants pilot pricing");
    const pill = within(screen.getByTestId("inbox-pill"));
    expect(pill.getByText("1 selected")).toBeTruthy();
    expect(pill.getByRole("button", { name: "Assign to bucket" })).toBeTruthy();
    expect(pill.getByRole("button", { name: "Create bucket from these" })).toBeTruthy();
    fireEvent.click(pill.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(rowIds()).not.toContain("c1"));
    expect(archive).toHaveBeenCalledWith("you@livecase.example", ["18f0c1"]);
    expect(screen.queryByTestId("inbox-pill")).toBeNull();
  });

  it("archives per account with the Gmail message ids, then removes the rows and clears the selection", async () => {
    const archive = vi.fn(async () => ({}));
    mountAll(archive);
    check("Subject u1"); check("Subject u2"); check("Subject u3");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(rowIds()).not.toContain("u1"));
    expect(archive).toHaveBeenCalledTimes(2);
    expect(archive).toHaveBeenCalledWith("you@livecase.example", ["18f0a1"]);
    expect(archive).toHaveBeenCalledWith("you@pa.example", ["18f0b2", "18f0c3"]);
    expect(rowIds()).not.toContain("u2");
    expect(rowIds()).not.toContain("u3");
    expect(screen.queryByTestId("inbox-pill")).toBeNull();
    expect(screen.queryByTestId("archived-note")).toBeNull();
  });

  it("on a thrown failure brings the rows back, re-selected, with the host's error", async () => {
    const archive = vi.fn(async () => { throw "Archive failed for you@livecase.example: Gmail 403 insufficient scope"; });
    mountAll(archive);
    check("Subject u1");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    const note = await screen.findByTestId("archived-note");
    expect(note.textContent).toContain("Gmail 403 insufficient scope");
    expect(note.textContent).toContain("1 of 1 email");
    expect(note.getAttribute("role")).toBe("alert");
    expect(rowIds()).toContain("u1");
    expect(within(screen.getByTestId("inbox-pill")).getByText("1 selected")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Archive" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("removes rows immediately and shows Archiving while the host call is pending, then Archived N", async () => {
    let release!: (v: unknown) => void;
    const archive = vi.fn(() => new Promise<unknown>(r => { release = r; }));
    mountAll(archive as never);
    check("Subject u2"); check("Subject u3");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(rowIds()).not.toContain("u2");
    expect(rowIds()).not.toContain("u3");
    expect(screen.queryByTestId("inbox-pill")).toBeNull();
    const prog = screen.getByTestId("archive-progress");
    expect(prog.textContent).toContain("Archiving 2 emails");
    expect(prog.getAttribute("aria-live")).toBe("polite");
    release({ archived: ["18f0b2", "18f0c3"], failed: [] });
    await waitFor(() => expect(screen.getByTestId("archive-progress").textContent).toBe("Archived 2 emails"));
    expect(screen.queryByTestId("archived-note")).toBeNull();
  });

  it("per-message partial failure restores only the failed rows and shows the host error", async () => {
    const archive = vi.fn(async () => ({ archived: ["18f0b2"], failed: [{ id: "18f0c3", error: "Gmail quota exceeded" }] }));
    mountAll(archive);
    check("Subject u2"); check("Subject u3");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    const note = await screen.findByTestId("archived-note");
    expect(note.textContent).toContain("1 of 2 emails");
    expect(note.textContent).toContain("Gmail quota exceeded");
    expect(rowIds()).not.toContain("u2");
    expect(rowIds()).toContain("u3");
    expect(within(screen.getByTestId("inbox-pill")).getByText("1 selected")).toBeTruthy();
  });

  it("a failing account brings back only its rows; the other account stays archived", async () => {
    const archive = vi.fn(async (account: string) => { if (account === "you@pa.example") throw new Error("Gmail quota exceeded"); return {}; });
    mountAll(archive);
    check("Subject u1"); check("Subject u2");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    const note = await screen.findByTestId("archived-note");
    expect(note.textContent).toContain("you@pa.example: Gmail quota exceeded");
    expect(rowIds()).not.toContain("u1");
    expect(rowIds()).toContain("u2");
    expect(within(screen.getByTestId("inbox-pill")).getByText("1 selected")).toBeTruthy();
  });

  it("does not archive the same rows twice while a batch is in flight", async () => {
    const archive = vi.fn(() => new Promise<unknown>(() => {}));
    mountAll(archive as never);
    check("Subject u1");
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    expect(archive).toHaveBeenCalledTimes(1);
  });

  describe("Mark as read and Mark as read and archive", () => {
    // Waiting rows are not open check items, so "bold" here means the Gmail UNREAD label (an open row is bold because it needs a decision).
    const wt = (id: string, ext: string, sourceId: string) => mail(id, { externalId: ext, sourceId, status: "waiting", labels: ["INBOX", "UNREAD"] });
    const stw: ScoutState = { ...testState, items: { ...testState.items, items: [...testState.items.items, wt("u1", "18f0a1", "s-gmail-lc"), wt("u2", "18f0b2", "s-gmail-pa"), wt("u3", "18f0c3", "s-gmail-pa")] } };
    const mountMark = (markRead: MarkReadMail, archive: ArchiveMail = vi.fn(async () => ({}))) => setup({ state: stw, markReadMail: markRead, archiveMail: archive });
    const unread = (id: string) => screen.getByTestId(`inbox-row-${id}`).getAttribute("data-unread");

    it("lists Mark as read, Mark as read and archive, then Archive in the bar, in that order", () => {
      mountMark(vi.fn(async () => ({})));
      check("Subject u1");
      const names = within(screen.getByTestId("inbox-pill")).getAllByRole("button").map(b => b.getAttribute("aria-label"));
      expect(names.slice(names.indexOf("Mark as read"), names.indexOf("Archive") + 1)).toEqual(["Mark as read", "Mark as read and archive", "Archive"]);
    });

    it("Mark as read sends archive:false per account, keeps the rows, and renders them read", async () => {
      const markRead = vi.fn(async (_a: string, ids: string[], _x: boolean) => ({ done: ids, failed: [] }));
      const archive = vi.fn(async () => ({}));
      mountMark(markRead, archive);
      expect(unread("u1")).toBe("true");
      check("Subject u1"); check("Subject u2"); check("Subject u3");
      fireEvent.click(screen.getByRole("button", { name: "Mark as read" }));
      await waitFor(() => expect(unread("u1")).toBeNull());
      expect(markRead).toHaveBeenCalledTimes(2);
      expect(markRead).toHaveBeenCalledWith("you@livecase.example", ["18f0a1"], false);
      expect(markRead).toHaveBeenCalledWith("you@pa.example", ["18f0b2", "18f0c3"], false);
      expect(archive).not.toHaveBeenCalled();
      expect(rowIds()).toEqual(expect.arrayContaining(["u1", "u2", "u3"]));
      expect(unread("u2")).toBeNull();
      expect(unread("u3")).toBeNull();
      expect(screen.queryByTestId("inbox-pill")).toBeNull();
      await waitFor(() => expect(screen.getByTestId("archive-progress").textContent).toBe("Marked 3 emails as read"));
      expect(screen.queryByTestId("archived-note")).toBeNull();
    });

    it("Mark as read also works on a bucketed row", async () => {
      const markRead = vi.fn(async (_a: string, ids: string[], _x: boolean) => ({ done: ids, failed: [] }));
      const bucketed = mail("g9", { externalId: "18f0d4", sourceId: "s-gmail-lc", ownerBucketId: "b-news" });
      setup({ state: { ...st, items: { ...st.items, items: [...st.items.items, bucketed] } }, markReadMail: markRead });
      check("Subject g9");
      fireEvent.click(screen.getByRole("button", { name: "Mark as read" }));
      await waitFor(() => expect(markRead).toHaveBeenCalledWith("you@livecase.example", ["18f0d4"], false));
    });

    it("Mark as read and archive sends archive:true per account and removes the rows", async () => {
      const markRead = vi.fn(async (_a: string, ids: string[], _x: boolean) => ({ done: ids, failed: [] }));
      const archive = vi.fn(async () => ({}));
      mountMark(markRead, archive);
      check("Subject u1"); check("Subject u2"); check("Subject u3");
      fireEvent.click(screen.getByRole("button", { name: "Mark as read and archive" }));
      await waitFor(() => expect(rowIds()).not.toContain("u1"));
      expect(markRead).toHaveBeenCalledWith("you@livecase.example", ["18f0a1"], true);
      expect(markRead).toHaveBeenCalledWith("you@pa.example", ["18f0b2", "18f0c3"], true);
      expect(archive).not.toHaveBeenCalled();
      expect(rowIds()).not.toContain("u2");
      expect(rowIds()).not.toContain("u3");
      expect(screen.queryByTestId("inbox-pill")).toBeNull();
      await waitFor(() => expect(screen.getByTestId("archive-progress").textContent).toBe("Marked 3 emails as read and archived"));
    });

    it("a partial failure puts back only the failed row, re-selected, with the host error; a retry sends only that row", async () => {
      const markRead = vi.fn(async (_a: string, _ids: string[], _x: boolean): Promise<{ done: string[]; failed: { id: string; error: string }[] }> => ({ done: ["18f0b2"], failed: [{ id: "18f0c3", error: "Gmail quota exceeded" }] }));
      mountMark(markRead);
      check("Subject u2"); check("Subject u3");
      fireEvent.click(screen.getByRole("button", { name: "Mark as read and archive" }));
      const note = await screen.findByTestId("archived-note");
      expect(note.textContent).toBe("Marked 1 of 2 as read and archived; 1 failed: you@pa.example: Gmail quota exceeded (still selected, try again)");
      expect(note.getAttribute("role")).toBe("alert");
      expect(rowIds()).not.toContain("u2");
      expect(rowIds()).toContain("u3");
      expect(within(screen.getByTestId("inbox-pill")).getByText("1 selected")).toBeTruthy();
      markRead.mockClear();
      markRead.mockImplementation(async (_a, ids) => ({ done: ids, failed: [] }));
      fireEvent.click(screen.getByRole("button", { name: "Mark as read and archive" }));
      await waitFor(() => expect(rowIds()).not.toContain("u3"));
      expect(markRead).toHaveBeenCalledTimes(1);
      expect(markRead).toHaveBeenCalledWith("you@pa.example", ["18f0c3"], true);
    });

    it("a mark-read failure makes the failed row bold again and says what failed", async () => {
      const markRead = vi.fn(async (_a: string, _ids: string[], _x: boolean): Promise<never> => { throw "Mark as read failed for you@livecase.example: Gmail 403"; });
      mountMark(markRead);
      check("Subject u1");
      fireEvent.click(screen.getByRole("button", { name: "Mark as read" }));
      const note = await screen.findByTestId("archived-note");
      expect(note.textContent).toBe("Marked 0 of 1 as read; 1 failed: you@livecase.example: Mark as read failed for you@livecase.example: Gmail 403 (still selected, try again)");
      expect(unread("u1")).toBe("true");
      expect(within(screen.getByTestId("inbox-pill")).getByText("1 selected")).toBeTruthy();
    });

    it("Archive still calls archiveMail and not the mark-read host command", async () => {
      const markRead = vi.fn(async () => ({}));
      const archive = vi.fn(async () => ({}));
      mountMark(markRead, archive);
      check("Subject u1");
      fireEvent.click(screen.getByRole("button", { name: "Archive" }));
      await waitFor(() => expect(rowIds()).not.toContain("u1"));
      expect(archive).toHaveBeenCalledWith("you@livecase.example", ["18f0a1"]);
      expect(markRead).not.toHaveBeenCalled();
    });
  });

  it("Find new suggestions renders on the inflow page and calls the handler; a failure shows on the page", async () => {
    const find = vi.fn(async () => { throw new Error("agent offline"); });
    setup({ state: testState, onFindSuggestions: find });
    const btn = screen.getByTestId("find-new-suggestions") as HTMLButtonElement;
    expect(btn.textContent).toContain("Find new suggestions");
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    expect(find).toHaveBeenCalledTimes(1);
    expect((await screen.findByTestId("find-error")).textContent).toContain("agent offline");
  });

  describe("bucket lists follow the selected account", () => {
    const scoped = (id: string, name: string, sourceId: string): Bucket => ({ id, name, code: name.slice(0, 2).toUpperCase(), workspaceId: null, enabled: true, priority: 50, trigger: "new_message", sourceIds: [sourceId], conditions: { match: "all", rules: [] }, steps: [], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0 });
    const two: ScoutState = { ...state, buckets: { ...state.buckets, buckets: [scoped("b-only-lc", "LC only bucket", "s-gmail-lc"), scoped("b-only-pa", "PA only bucket", "s-gmail-pa")] },
      items: { ...state.items, items: state.items.items.map(i => ({ ...i, ownerBucketId: undefined })) } };
    const menuNames = async (rowId: string) => {
      fireEvent.keyDown(within(screen.getByTestId(`inbox-row-${rowId}`)).getByRole("button", { name: /Change bucket/ }), { key: "Enter" });
      await screen.findAllByRole("menuitem");
      const names = screen.getAllByRole("menuitem").map(m => m.textContent);
      fireEvent.keyDown(document.body, { key: "Escape" });
      return names;
    };
    it("the move menu lists only the selected account's buckets, and switching accounts switches the list", async () => {
      setup({ state: two });
      expect(await menuNames("u1")).toEqual(expect.arrayContaining(["LC only bucket"]));
      expect(await menuNames("u1")).not.toContain("PA only bucket");
      fireEvent.click(screen.getByRole("radio", { name: "you@pa.example" }));
      const pa = await menuNames("u2");
      expect(pa).toContain("PA only bucket");
      expect(pa).not.toContain("LC only bucket");
    });
    it("the Assign to bucket picker never offers another account's buckets, for one email or a mixed selection", async () => {
      setup({ state: two });
      check("Subject u1");
      fireEvent.click(screen.getByRole("button", { name: "Assign to bucket" }));
      const d = within(screen.getByRole("dialog", { name: "Assign to bucket" }));
      expect(d.queryByRole("button", { name: /LC only bucket/ })).toBeTruthy();
      expect(d.queryByRole("button", { name: /PA only bucket/ })).toBeNull();
    });
    it("a selection spanning two accounts has no common bucket: Assign to bucket is disabled with the reason", async () => {
      setup({ state: two });
      fireEvent.click(screen.getByRole("radio", { name: "All inboxes" }));
      check("Subject u1"); check("Subject u2");
      expect((screen.getByRole("button", { name: "Assign to bucket" }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId("pill-multi-inbox").textContent).toBe("Select emails from one inbox");
      expect(screen.queryByRole("dialog", { name: "Assign to bucket" })).toBeNull();
    });
  });
});

describe("InflowInbox: suggested buckets strip", () => {
  const sugg: Bucket = { id: "b-sugg", name: "Receipts", code: "RC", workspaceId: null, enabled: false, suggested: true, priority: 9, trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [] },
    steps: [], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0,
    suggestion: { pattern: "receipts", summary: "Receipts you archive every week", matchedItemIds: ["u1"], detectedAt: "2026-11-15T00:00:00Z", windowDays: 30, status: "pending" } };
  const st: ScoutState = { ...state, buckets: { ...state.buckets, buckets: [...state.buckets.buckets, sugg] } };

  it("shows a pending suggestion matched to account A with A selected, not with B, and Add bucket passes A's source id", () => {
    const onAcceptSuggested = vi.fn();
    const onDismissSuggested = vi.fn();
    setup({ state: st, onAcceptSuggested, onDismissSuggested });
    fireEvent.click(screen.getByRole("radio", { name: /Gmail · LiveCase|livecase/i }));
    const strip = within(screen.getByRole("region", { name: "Suggested buckets" }));
    expect(strip.getByText("Receipts")).toBeTruthy();
    expect(strip.getByText("Receipts you archive every week")).toBeTruthy();
    expect(strip.getByText("1 email")).toBeTruthy();
    fireEvent.click(strip.getByRole("button", { name: "Add bucket Receipts" }));
    expect(onAcceptSuggested).toHaveBeenCalledWith("b-sugg", "s-gmail-lc");
    fireEvent.click(strip.getByRole("button", { name: "Dismiss Receipts" }));
    expect(onDismissSuggested).toHaveBeenCalledWith("b-sugg");
    fireEvent.click(screen.getByRole("radio", { name: /Gmail · Parent Association|pa\.example|Parent/i }));
    expect(screen.queryByRole("region", { name: "Suggested buckets" })).toBeNull();
  });
});

describe("Desktop intake", () => {
  it("limits approval to selected rows and removes only successful decisions", async () => {
    const p = setup({ intakeActive: true });
    expect(rowIds()).toContain("g1");
    fireEvent.change(screen.getByLabelText("Item type"), { target: { value: "email" } });
    expect(rowIds()).not.toContain("g1");
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    check("Steven Hyde wants pilot pricing");
    const clients = screen.getByTestId("inbox-section-b-client");
    fireEvent.click(within(clients).getByRole("button", { name: "Approve (1)" }));
    await waitFor(() => expect(rowIds()).not.toContain("c1"));
    expect(rowIds()).toContain("c2");
    expect(p.onDecision).toHaveBeenCalledTimes(1);
  });

  it("moves an item through Scout's move handler without approving", async () => {
    const p = setup({ intakeActive: true });
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const dataTransfer = { setData: vi.fn(), getData: () => "c1" };
    fireEvent.dragStart(screen.getByTestId("inbox-row-c1"), { dataTransfer });
    fireEvent.drop(screen.getByTestId("inbox-section-b-bug"), { dataTransfer });
    await waitFor(() => expect(p.onMoveItem).toHaveBeenCalledWith("c1", "b-client", "b-bug"));
    expect(p.onDecision).not.toHaveBeenCalled();
  });
});

describe("InflowInbox: group Approve count is scoped to its own group", () => {
  const approveLabel = (id: string) => within(screen.getByTestId(`inbox-section-${id}`)).getByRole("button", { name: /^(Approve|Retry) \(\d+\)$/ }).textContent;
  it("a selection in another group does not change this group's Approve count; a selection in this group narrows it", () => {
    setup({ intakeActive: true });
    fireEvent.change(screen.getByLabelText("Item type"), { target: { value: "email" } });
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const before = approveLabel("b-client");
    expect(before).not.toBe("Approve (0)");
    const other = state.items.items.find(i => i.ownerBucketId === "b-bug" && rowIds().includes(i.id))!;
    check(other.title);
    expect(approveLabel("b-client")).toBe(before);
    check(other.title);
    check("Steven Hyde wants pilot pricing");
    expect(approveLabel("b-client")).toBe("Approve (1)");
  });
});

it("keeps failed Intake actions in review when the host refuses an archive", async () => {
  const buckets = state.buckets.buckets.map(b => b.id === "b-client"
    ? { ...b, steps: [{ id: "archive", kind: "archive" as const, label: "Archive" }] } : b);
  const runApi = {
    state: async () => ({ buckets: [{ bucket_id: "b-client", current_revision: "r1" }] }),
    runItem: async () => ({ proposal: { id: "p", state: "failed", results: [{ step_id: "archive", state: "failed", error: "Archive denied" }] } }),
  };
  const p = setup({ intakeActive: true, state: { ...state, sample: false, buckets: { ...state.buckets, buckets } }, runApi: runApi as never });
  const row = screen.getByTestId("inbox-row-c1");
  fireEvent.click(within(row).getByRole("button", { name: /^Approve: / }));
  await waitFor(() => expect(screen.getByTestId("inbox-row-c1").textContent).toContain("Archive denied"));
  expect(p.onDecision).not.toHaveBeenCalled();
});
