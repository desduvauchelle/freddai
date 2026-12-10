import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InflowCheck } from "../inflow/InflowCheck";
import { NOW, testCheck, testState } from "../inflow/test-state";
import { makeProposal } from "../fixture-proposals";
import type { ProposalView } from "./proposals-model";
import { confidenceTone, ConfidenceChip } from "./ProposalParts";
import { testProposals } from "./test-proposals";
import { useProposals, type ProposalsApi } from "./useProposals";

const noop = () => {};
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

// c1 and c2 share one baby monitor group; c1 has 92% confidence, c2 has 75%.
const state = { ...testState, items: { ...testState.items, items: testState.items.items.map(i => (i.id === "c2" ? { ...i, workspaceId: "w-lc", projectId: "p-support", confidence: 0.75 } : i.id === "c1" ? { ...i, confidence: 0.92 } : i)) } };
const pending = (): ProposalView[] => testProposals().filter(p => p.state === "pending" && ["p-c1", "p-c2"].includes(p.id));

function setup(over: Partial<ProposalsApi> = {}) {
  const list = pending();
  const api = {
    isAvailable: () => true,
    proposals: vi.fn(async (o?: { state?: string }) => ({ proposals: o?.state === "pending" ? list : [] })),
    respond: vi.fn(async (id: string) => ({ proposal: { ...list.find(p => p.id === id)!, state: "executed" as const } })),
    issueAction: vi.fn(async () => ({ issue: {} as never })),
    runStatus: vi.fn(),
    ...over,
  } as unknown as ProposalsApi & { respond: ReturnType<typeof vi.fn> };
  function H() {
    const pc = useProposals({ api, now: () => NOW });
    return <InflowCheck state={state} now={NOW} check={testCheck} proposals={pc} trainingBucketIds={new Set(["b-client"])}
      onOpenItem={noop} onDecision={noop} onOpenBucket={noop} onEditBucket={noop} onFinish={noop} />;
  }
  render(<H />);
  return api;
}
const group = () => within(screen.getByTestId("rows-b-client|w-lc").closest("[data-testid^='group-']") as HTMLElement);

describe("bucket bulk actions", () => {
  it("select-all checks every row and Approve selected runs them in order with progress", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const calls: string[] = [];
    const api = setup({ respond: vi.fn(async (id: string) => { calls.push(id); if (id === "p-c1") await gate; return { proposal: { ...makeProposal({ id, item_id: id === "p-c1" ? "c1" : "c2" }), state: "executed" as const } }; }) as never });
    await flush();
    expect(group().queryByRole("button", { name: /^Approve \(/ })).toBeNull();
    fireEvent.click(group().getByRole("checkbox", { name: "Select all" }));
    expect(group().getByRole("button", { name: "Approve (2)" })).toBeTruthy();
    expect(group().getByRole("button", { name: "Skip (2)" })).toBeTruthy();
    fireEvent.click(group().getByRole("button", { name: "Approve (2)" }));
    await flush();
    expect(screen.getByTestId("bulk-progress").textContent).toBe("Approving 1 of 2");
    release();
    await flush();
    expect(calls).toEqual(["p-c1", "p-c2"]);
    expect(screen.getByTestId("bulk-progress").textContent).toBe("Approved 2 of 2");
    expect(api.respond).toHaveBeenCalledTimes(2);
  });

  it("Reject selected rejects only the ticked rows through the Ignore path", async () => {
    const api = setup();
    await flush();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Mantle Tax wants the site copy changed" }));
    fireEvent.click(group().getByRole("button", { name: "Skip (1)" }));
    await flush();
    expect(api.respond.mock.calls).toEqual([["p-c2", "reject"]]);
    expect(screen.getByTestId("bulk-progress").textContent).toBe("Skipped 1 of 1");
  });

  it("a failing row keeps its error visible and the rest still run", async () => {
    setup({ respond: vi.fn().mockRejectedValueOnce(new Error("Gmail refused")).mockResolvedValue({ proposal: { ...makeProposal({ id: "p-c2", item_id: "c2" }), state: "executed" } }) as never });
    await flush();
    fireEvent.click(group().getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(group().getByRole("button", { name: "Approve (2)" }));
    await flush();
    expect(screen.getByTestId("bulk-progress").textContent).toBe("Approved 1 of 2, 1 failed: Steven Hyde wants pilot pricing. Reason: Gmail refused");
    expect(within(screen.getByTestId("proposal-row-p-c1")).getByText("Gmail refused")).toBeTruthy();
  });
});

describe("confidence chip", () => {
  it("bands: grey under 70, amber 70-89, green 90+", () => {
    expect([0.5, 0.694, 0.7, 0.89, 0.9, 1].map(confidenceTone)).toEqual(["low", "low", "mid", "mid", "high", "high"]);
  });
  it("renders 92% and hides when absent", () => {
    const { rerender } = render(<ConfidenceChip value={0.92} />);
    expect(screen.getByTestId("confidence-chip").textContent).toBe("92%");
    expect(screen.getByTestId("confidence-chip").getAttribute("data-tone")).toBe("high");
    rerender(<ConfidenceChip />);
    expect(screen.queryByTestId("confidence-chip")).toBeNull();
  });
  it("rows show each item's confidence", async () => {
    setup();
    await flush();
    expect(within(screen.getByTestId("proposal-row-p-c1")).getByTestId("confidence-chip").textContent).toBe("92%");
    expect(within(screen.getByTestId("proposal-row-p-c2")).getByTestId("confidence-chip").getAttribute("data-tone")).toBe("mid");
  });

  it("a failed run keeps an enabled Retry, is included in the bulk Approve, and an unchanged failed answer is a failure with the stored error", async () => {
    const failedP = (id: string, item: string, extra: object = {}) => ({ proposal: { ...makeProposal({ id, item_id: item }), state: "failed" as const, results: [{ step_id: "s1", state: "failed", error: "label not found" }], ...extra } });
    const api = setup({ respond: vi.fn(async (id: string) => (id === "p-c1" ? failedP(id, "c1") : { proposal: { ...makeProposal({ id, item_id: "c2" }), state: "executed" as const } })) as never });
    await flush();
    fireEvent.click(group().getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(group().getByRole("button", { name: "Approve (2)" }));
    await flush();
    // The failed result is a failure in the banner, never "Approved".
    expect(screen.getByTestId("bulk-progress").textContent).toBe("Approved 1 of 2, 1 failed: Steven Hyde wants pilot pricing. Reason: label not found");
    const row = within(screen.getByTestId("proposal-row-p-c1"));
    expect(row.getByText("label not found")).toBeTruthy();
    const retry = row.getByRole("button", { name: "Retry" });
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    // The host answers the retry with the stored failure (unchanged): shown as a failure, not success.
    api.respond.mockImplementation(async (id: string) => ({ ...failedP(id, "c1"), unchanged: true }));
    fireEvent.click(retry);
    await flush();
    expect(row.getByText(/Not retried, the host returned the earlier result: label not found/)).toBeTruthy();
    expect(row.getByRole("button", { name: "Retry" })).toBeTruthy();
    // The failed row is selectable again, so the bulk Approve includes it.
    expect(group().getByRole("button", { name: "Retry (1)" })).toBeTruthy();
  });

  it("a refused retry (bucket changed) keeps the row failed with the host's text, and an unsupported step's error shows on the row", async () => {
    const stale = "Bucket changed since this was proposed, so the old plan is not run again; run the email again to plan it with the current rule";
    const partialP = { proposal: { ...makeProposal({ id: "p-c1", item_id: "c1" }), state: "partial" as const, results: [{ step_id: "s1", state: "executed" }, { step_id: "s2", state: "unsupported", error: "notify has no executor yet: nothing was done" }] } };
    const api = setup({ respond: vi.fn(async () => partialP) as never });
    await flush();
    fireEvent.click(within(screen.getByTestId("proposal-row-p-c1")).getByRole("button", { name: "Approve" }));
    await flush();
    const row = within(screen.getByTestId("proposal-row-p-c1"));
    expect(row.getByText("notify has no executor yet: nothing was done")).toBeTruthy();
    api.respond.mockRejectedValue(new Error(stale));
    fireEvent.click(row.getByRole("button", { name: "Retry" }));
    await flush();
    expect(row.getByText(stale)).toBeTruthy();
    expect(row.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
