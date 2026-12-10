import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InflowCheck } from "../inflow/InflowCheck";
import { InboxScopeProvider, useInboxFilterState } from "../InboxFilter";
import { InflowInbox } from "../inflow/InflowInbox";
import { flatAllView } from "../inflow/test-view";
import { NOW, testCheck, testState } from "../inflow/test-state";
import { makeProposal } from "../fixture-proposals";
import type { ProposalView } from "./proposals-model";
import { useProposals, type ProposalsApi } from "./useProposals";

const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); });
const noop = () => {};

const failedC1 = (over: Partial<ProposalView> = {}) => makeProposal({ id: "p-f1", item_id: "c1", state: "failed", created_at: NOW - 60 * 60_000, results: [{ claim_id: null, step_id: "s1", state: "failed", error: "label not found" }], ...over });
const partialH1 = () => makeProposal({ id: "p-h1", item_id: "h1", bucket_id: "b-news", state: "partial", created_at: NOW - 50 * 60_000, results: [{ claim_id: null, step_id: "s1", state: "executed" }, { claim_id: null, step_id: "s2", state: "unsupported", error: "notify has no executor yet: nothing was done" }] });

/** A cold start: the host lists proposals by state and nothing was touched this session. */
function api(byState: Partial<Record<string, ProposalView[]>>) {
  return {
    isAvailable: () => true,
    proposals: vi.fn(async (o?: { state?: string }) => ({ proposals: byState[o?.state ?? ""] ?? [] })),
    respond: vi.fn(async (id: string) => ({ retried: true, proposal: { ...[...Object.values(byState).flat()].find(p => p?.id === id)!, state: "executed" as const, results: [] } })),
    issueAction: vi.fn(), runStatus: vi.fn(),
  } as unknown as ProposalsApi & { respond: ReturnType<typeof vi.fn> };
}

describe("Retry after an app restart", () => {
  it("InflowCheck: a failed row shows its stored error and Retry, is selectable, the group button says Retry (1) and calls the approve path", async () => {
    const a = api({ failed: [failedC1()] });
    function H() { const pc = useProposals({ api: a, now: () => NOW }); return <InflowCheck state={testState} now={NOW} check={testCheck} proposals={pc} onOpenItem={noop} onDecision={noop} onOpenBucket={noop} onEditBucket={noop} onFinish={noop} />; }
    render(<H />);
    await flush();
    const row = within(screen.getByTestId("proposal-row-p-f1"));
    expect(row.getByText("label not found")).toBeTruthy();
    expect((row.getByRole("button", { name: "Retry" }) as HTMLButtonElement).disabled).toBe(false);
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    fireEvent.click(g.getByRole("checkbox", { name: "Select Steven Hyde wants pilot pricing" }));
    fireEvent.click(g.getByRole("button", { name: "Retry (1)" }));
    await flush();
    expect(a.respond).toHaveBeenCalledWith("p-f1", "approve");
    expect(screen.getByTestId("bulk-progress").textContent).toBe("Approved 1 of 1");
  });

  it("InflowInbox (the live view): failed and partial rows show Retry, the group button says Retry (N) and counts them", async () => {
    const a = api({ failed: [failedC1()], partial: [makeProposal({ id: "p-f2", item_id: "c2", state: "partial", created_at: NOW - 60 * 60_000, results: [{ claim_id: null, step_id: "s2", state: "unsupported", error: "notify has no executor yet: nothing was done" }] })] });
    function H() { const pc = useProposals({ api: a, now: () => NOW }); return <InflowInbox state={testState} now={NOW} check={testCheck} proposals={pc} onOpenItem={noop} onDecision={noop} onFinish={noop} onCreateBucket={noop} onMoveItem={async () => undefined} />; }
    render(<H />);
    flatAllView();
    await flush();
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const sec = within(screen.getByTestId("inbox-section-b-client"));
    expect(sec.getByText("label not found")).toBeTruthy();
    expect(sec.getByText("notify has no executor yet: nothing was done")).toBeTruthy();
    const retry = sec.getByRole("button", { name: "Retry (2)" });
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(retry);
    await flush();
    expect(a.respond.mock.calls.map(c => c[0]).sort()).toEqual(["p-f1", "p-f2"]);
  });

  it("a newer pending proposal wins over an older failed one; a newer executed one hides it", async () => {
    const pending = makeProposal({ id: "p-new", item_id: "c1", state: "pending", created_at: NOW - 5 * 60_000 });
    const a = api({ pending: [pending], failed: [failedC1()], executed: [makeProposal({ id: "p-ex", item_id: "c2", state: "executed", created_at: NOW - 5 * 60_000 }), ] });
    const olderFailedC2 = makeProposal({ id: "p-f2", item_id: "c2", state: "failed", created_at: NOW - 60 * 60_000 });
    (a.proposals as ReturnType<typeof vi.fn>).mockImplementation(async (o?: { state?: string }) => ({ proposals: o?.state === "pending" ? [pending] : o?.state === "failed" ? [failedC1(), olderFailedC2] : o?.state === "executed" ? [makeProposal({ id: "p-ex", item_id: "c2", state: "executed", created_at: NOW - 5 * 60_000 })] : [] }));
    function H() { const pc = useProposals({ api: a, now: () => NOW }); return <InflowCheck state={testState} now={NOW} check={testCheck} proposals={pc} onOpenItem={noop} onDecision={noop} onOpenBucket={noop} onEditBucket={noop} onFinish={noop} />; }
    render(<H />);
    await flush();
    expect(screen.getByTestId("proposal-row-p-new")).toBeTruthy();
    expect(screen.queryByTestId("proposal-row-p-f1")).toBeNull();
    expect(screen.queryByTestId("proposal-row-p-f2")).toBeNull();
    expect(screen.queryByTestId("failed-actions")).toBeNull();
  });

  it("an item with no row (archived by an earlier step) appears under Failed actions with a working Retry", async () => {
    const a = api({ partial: [partialH1()] });
    function H() { const pc = useProposals({ api: a, now: () => NOW }); return <InflowInbox state={testState} now={NOW} check={testCheck} proposals={pc} onOpenItem={noop} onDecision={noop} onFinish={noop} onCreateBucket={noop} onMoveItem={async () => undefined} />; }
    render(<H />);
    flatAllView();
    await flush();
    const box = within(screen.getByTestId("failed-actions"));
    expect(box.getByText("Failed actions (1)")).toBeTruthy();
    expect(box.getByText("notify has no executor yet: nothing was done")).toBeTruthy();
    expect(box.queryByRole("button", { name: /Retry all/ })).toBeNull();
    fireEvent.click(box.getByRole("button", { name: "Retry Weekly digest from Acme" }));
    await flush();
    expect(a.respond).toHaveBeenCalledWith("p-h1", "approve");
    expect(box.getByText("Retried: done")).toBeTruthy();
  });

  it("with several failures it offers Retry all (N) and reports a shared reason once", async () => {
    const mk = (id: string, item: string) => makeProposal({ id, item_id: item, bucket_id: "b-news", state: "failed", created_at: NOW - 50 * 60_000, results: [{ claim_id: null, step_id: "s1", state: "failed", error: "Gmail 403" }] });
    const a = api({ failed: [mk("p-a", "h1"), mk("p-b", "gone-9")] });
    a.respond.mockImplementation(async (id: string) => ({ proposal: mk(id, id === "p-a" ? "h1" : "gone-9") }));
    function H() { const pc = useProposals({ api: a, now: () => NOW }); return <InflowInbox state={testState} now={NOW} check={testCheck} proposals={pc} onOpenItem={noop} onDecision={noop} onFinish={noop} onCreateBucket={noop} onMoveItem={async () => undefined} />; }
    render(<H />);
    flatAllView();
    await flush();
    const box = within(screen.getByTestId("failed-actions"));
    fireEvent.click(box.getByRole("button", { name: "Retry all (2)" }));
    await flush();
    expect(a.respond).toHaveBeenCalledTimes(2);
    expect(box.getByTestId("failed-actions-banner").textContent).toMatch(/^Retried 0 of 2, 2 failed: .*\. Reason: Gmail 403$/);
  });

  const inbox = (a: ReturnType<typeof api>, st = testState, now = NOW) => {
    function H() { const pc = useProposals({ api: a, now: () => now }); return <InflowInbox state={st} now={now} check={testCheck} proposals={pc} onOpenItem={noop} onDecision={noop} onFinish={noop} onCreateBucket={noop} onMoveItem={async () => undefined} />; }
    return <H />;
  };

  it("the box lists only items without a row: a visible failed row is retried from its row, counts agree, every line has Retry", async () => {
    const a = api({ failed: [failedC1()], partial: [partialH1()] });
    render(inbox(a));
    flatAllView();
    await flush();
    const box = within(screen.getByTestId("failed-actions"));
    expect(box.getByText("Failed actions (1)")).toBeTruthy();
    expect(box.getAllByRole("listitem")).toHaveLength(1);
    expect(box.getAllByRole("button", { name: /^Retry / })).toHaveLength(1);
    expect(box.queryByRole("button", { name: /Retry all/ })).toBeNull();
    expect(box.queryByText(/label not found/)).toBeNull();
    expect(screen.getByTestId("inbox-row-c1")).toBeTruthy();
  });

  it("an item hidden by the account filter is still reachable from the box, with a working Retry", async () => {
    // The shared inbox filter is on the first account: c2 belongs to the other account and has no row there.
    localStorage.setItem("freddai.scout.inboxFilter", "s-gmail-lc");
    const c2 = makeProposal({ id: "p-f2", item_id: "c2", state: "failed", created_at: NOW - 60 * 60_000, results: [{ claim_id: null, step_id: "s1", state: "failed", error: "label not found" }] });
    const a = api({ failed: [failedC1(), c2] });
    const st = { ...testState, items: { ...testState.items, items: testState.items.items.map(i => (i.id === "c2" ? { ...i, sourceId: "s-gmail-pa" } : i)) } };
    function Scoped() { const scope = useInboxFilterState(st.items.sources); return <InboxScopeProvider value={scope}>{inbox(a, st)}</InboxScopeProvider>; }
    render(<Scoped />);
    await flush();
    expect(screen.queryByTestId("inbox-row-c2")).toBeNull();
    const box = within(screen.getByTestId("failed-actions"));
    expect(box.getByText("Failed actions (1)")).toBeTruthy();
    fireEvent.click(box.getByRole("button", { name: /^Retry / }));
    await flush();
    expect(a.respond).toHaveBeenCalledWith("p-f2", "approve");
  });

  it("everything retried: lines and count update, no 'did not finish' text, and the box and the failed-today notice go", async () => {
    const mk = (id: string, item: string) => makeProposal({ id, item_id: item, bucket_id: "b-news", state: "failed", created_at: NOW - 60_000, decided_at: NOW - 60_000, results: [{ claim_id: null, step_id: "s1", state: "failed", error: "jev: boom" }] });
    const a = api({ failed: [mk("p-a", "h1"), mk("p-b", "gone-9")] });
    a.respond.mockImplementation(async (id: string) => ({ retried: true, proposal: { ...mk(id, id === "p-a" ? "h1" : "gone-9"), state: "executed", results: [] } }));
    render(inbox(a));
    flatAllView();
    await flush();
    expect(screen.getByTestId("inflow-failures").textContent).toContain("2 bucket actions failed today");
    expect(within(screen.getByTestId("failed-actions")).getByText("Failed actions (2)")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("failed-actions")).getByRole("button", { name: "Retry all (2)" }));
    await flush();
    expect(screen.getByTestId("failed-actions").textContent).not.toMatch(/did not finish/);
    expect(screen.getByTestId("failed-actions").textContent).toContain("Retried: done");
    expect(screen.queryByTestId("inflow-failures")).toBeNull();
    await flush(6000);
    expect(screen.queryByTestId("failed-actions")).toBeNull();
  });

  it("the failed-today notice counts only the latest proposal per email: an older failure behind a newer executed run is not counted", async () => {
    const older = makeProposal({ id: "p-old", item_id: "c1", state: "failed", created_at: NOW - 3 * 60_000, decided_at: NOW - 3 * 60_000, results: [{ claim_id: null, step_id: "s1", state: "failed", error: "jev: boom" }] });
    const newer = makeProposal({ id: "p-new", item_id: "c1", state: "executed", created_at: NOW - 60_000, decided_at: NOW - 60_000 });
    render(inbox(api({ failed: [older], executed: [newer] })));
    await flush();
    expect(screen.queryByTestId("inflow-failures")).toBeNull();
    expect(screen.queryByTestId("failed-actions")).toBeNull();
  });
});

