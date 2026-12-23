import { useReducer } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InflowCheck } from "./InflowCheck";
import { NOW, testCheck, testState } from "./test-state";
import type { InflowCheck as Check, ScoutState } from "../types";
import { reduce } from "../scout-reducer";
import { makeProposal } from "../fixture-proposals";
import { approveRequestId } from "./approve-item";

afterEach(cleanup);

function setup(check: Check = testCheck) {
  const p = {
    onOpenItem: vi.fn(), onDecision: vi.fn(),
    onOpenBucket: vi.fn(), onEditBucket: vi.fn(), onFinish: vi.fn(),
  };
  const ui = (c: Check) => <InflowCheck state={testState} now={NOW} check={c} {...p} />;
  const r = render(ui(check));
  return { ...p, rerender: (c: Check) => r.rerender(ui(c)) };
}

describe("InflowCheck", () => {
  it("names every unreadable account with its error, loudly", () => {
    const state = { ...testState, items: { ...testState.items, unreadable: [{ sourceId: "s-gmail-pa", error: "HTTP 403: Delegation denied" }, { sourceId: "src-unknown", error: "not_authed" }] } };
    render(<InflowCheck state={state} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />);
    const box = screen.getByTestId("unreadable-sources");
    expect(box.getAttribute("role")).toBe("alert");
    expect(box.textContent).toContain("Couldn't read you@pa.example: HTTP 403: Delegation denied");
    expect(box.textContent).toContain("Couldn't read src-unknown: not_authed");
  });
  it("shows no unreadable banner when everything was readable", () => {
    setup();
    expect(screen.queryByTestId("unreadable-sources")).toBeNull();
  });
  it("shows the headline counts and eyebrow", () => {
    setup();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("12 came in today. 5 handled. 4 to double-check.");
    expect(within(screen.getByTestId("inflow-summary")).getByRole("heading", { level: 1 })).toBeTruthy();
    expect(screen.getByText("MONDAY, NOV 16 · TODAY")).toBeTruthy();
    expect(screen.getByText(/2 more are waiting on other people/)).toBeTruthy();
    expect(screen.getByText("2 h 40 m")).toBeTruthy();
    expect(screen.getByText("Last sync 2 min ago")).toBeTruthy();
    expect(screen.getByText("from 4 of 4 sources")).toBeTruthy();
  });

  it("groups by bucket x workspace, client first, first group open, the rest collapsed", () => {
    setup();
    const groups = screen.getAllByTestId(/^group-b/);
    expect(groups.map(g => g.getAttribute("data-testid"))).toEqual(["group-b-client|w-lc", "group-b-client|w-pa", "group-b-bug|w-lc"]);
    expect(within(groups[0]!).getByText("Client requests")).toBeTruthy();
    expect(within(groups[0]!).getByText(/LiveCase/)).toBeTruthy();
    expect(within(groups[1]!).getByText(/Parent Association/)).toBeTruthy();
    expect(groups.map(g => within(g).getByRole("button", { expanded: g === groups[0] }).getAttribute("aria-expanded"))).toEqual(["true", "false", "false"]);
    expect(within(groups[0]!).getByRole("checkbox", { name: "Select all" })).toBeTruthy();
    expect(within(groups[0]!).queryByRole("button", { name: /Approve all/ })).toBeNull();
    expect(within(screen.getByRole("region", { name: "Needs review" })).getByRole("region", { name: "Client requests" })).toBeTruthy();
    // Group header says the bucket, so cards carry no "Bucket ·" tag.
    expect(within(groups[0]!).queryByText(/Bucket ·/)).toBeNull();
  });

  it("collapses and expands a group like Handled for you", () => {
    setup();
    const g = within(screen.getByTestId("group-b-client|w-pa"));
    expect(g.queryByRole("button", { name: "Mantle Tax wants the site copy changed" })).toBeNull();
    fireEvent.click(g.getAllByRole("button")[0]!);
    expect(g.getByRole("button", { name: "Mantle Tax wants the site copy changed" })).toBeTruthy();
  });

  it("shows Baby monitor with the pipeline and switches the selected bucket only", () => {
    const onAutomatic = vi.fn();
    render(<InflowCheck state={testState} now={NOW} check={testCheck}
      trainingBucketIds={new Set(["b-bug"])} onAutomatic={onAutomatic} onOpenItem={vi.fn()} onDecision={vi.fn()}
      onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />);
    const training = within(screen.getByRole("region", { name: "Baby monitor" }));
    expect(training.getByTestId("group-b-bug|w-lc")).toBeTruthy();
    expect(training.queryByTestId("group-b-client|w-lc")).toBeNull();
    fireEvent.click(training.getByRole("button", { name: "Switch to Automatic" }));
    expect(onAutomatic).toHaveBeenCalledExactlyOnceWith("b-bug");
    expect(screen.getByRole("region", { name: "Pipeline" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Waiting on others" })).toBeTruthy();
  });

  it("the Baby monitor badge carries the shared Baby icon", () => {
    render(<InflowCheck state={testState} now={NOW} check={testCheck} trainingBucketIds={new Set(["b-bug"])} onOpenItem={vi.fn()} onDecision={vi.fn()} onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />);
    const badge = screen.getAllByTestId("training-badge")[0]!;
    expect(badge.textContent).toBe("Baby monitor");
    expect(badge.querySelector("svg")?.getAttribute("class")).toContain("lucide-baby");
  });

  it("Handled for you rows with a host proposal get an Undo button", () => {
    const onUndo = vi.fn();
    const state = { ...testState, items: { ...testState.items, items: testState.items.items.map(i => (i.id === "h3" ? { ...i, proposalId: "prop-h3", autoRun: { text: "Client requests · Archive", confidence: 1, undoable: true } } : i)) } };
    render(<InflowCheck state={state} now={NOW} check={testCheck} onUndo={onUndo} onOpenItem={vi.fn()} onDecision={vi.fn()}
      onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />);
    const row = within(screen.getByTestId("handled-b-client"));
    fireEvent.click(row.getByRole("button", { name: /Client requests/ }));
    const item = state.items.items.find(i => i.id === "h3")!;
    fireEvent.click(row.getByRole("button", { name: `Undo ${item.title}` }));
    expect(onUndo).toHaveBeenCalledWith("prop-h3");
  });

  it("every email is a row: no lead card, no 'Showing 1 of', no 'more' list, no Edit / follow-through / Suggest automation", () => {
    setup();
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    expect(g.getByTestId("review-row-c1")).toBeTruthy();
    expect(g.queryByText(/Showing 1 of/)).toBeNull();
    for (const name of ["Edit", "Suggest automation", "Not now", "Ignore"]) expect(g.queryByRole("button", { name })).toBeNull();
    expect(g.queryByLabelText("Needs follow-through")).toBeNull();
    expect(g.queryByText(/more$/)).toBeNull();
    // Bucket name once: the card header, no duplicate h3 above it.
    expect(screen.queryByRole("heading", { level: 3, name: "Client requests" })).toBeNull();
  });

  it("a row shows sender, Scout's action and the amber 'Needs you' reason; the group says what Scout does to each", () => {
    setup();
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    const row = within(g.getByTestId("review-row-c1"));
    expect(row.getByTestId("action-chain").textContent).toBe("Approve & send");
    expect(row.getByTestId("needs-you").textContent).toBe("Needs you: a quote over $1,000 needs your OK");
    expect(g.getByTestId("do-line").textContent).toBe("For each: Approve & send");
  });

  it("per-row Approve / Skip fall back to onDecision and the row stays in place with its outcome", async () => {
    const p = setup();
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    fireEvent.click(within(g.getByTestId("review-row-c1")).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(within(g.getByTestId("review-row-c1")).getByRole("status").textContent).toBe("Approved"));
    expect(p.onDecision).toHaveBeenCalledWith("c1", "approve");
    expect(within(g.getByTestId("review-row-c1")).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(g.getByTestId("review-row-c1").getAttribute("data-done")).toBe("true");
  });

  it("approving a proposal-less row in a bucket with steps runs them; failure keeps the row open with the host error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const state = { ...testState, sample: false, buckets: { ...testState.buckets, buckets: testState.buckets.buckets.map(b => (b.id === "b-client" ? { ...b, steps: [{ id: "s1", kind: "archive" as const, label: "Archive" }] } : b)) } };
    const runItem = vi.fn()
      .mockResolvedValueOnce({ proposal: { id: "p", state: "failed", results: [{ step_id: "s1", state: "failed", error: "Gmail 403" }] } })
      .mockResolvedValueOnce({ proposal: { id: "p", state: "executed", results: [] } });
    const runApi = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b-client", current_revision: "r1" }] })), runItem } as never;
    const onDecision = vi.fn();
    render(<InflowCheck state={state} now={NOW} check={testCheck} runApi={runApi} onOpenItem={vi.fn()} onDecision={onDecision} onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />);
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    fireEvent.click(within(g.getByTestId("review-row-c1")).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(within(g.getByTestId("review-row-c1")).getByText("Gmail 403")).toBeTruthy());
    expect(onDecision).not.toHaveBeenCalled();
    expect(g.getByTestId("review-row-c1").getAttribute("data-done")).not.toBe("true");
    fireEvent.click(within(g.getByTestId("review-row-c1")).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(onDecision).toHaveBeenCalledWith("c1", "approve"));
    expect(runItem).toHaveBeenCalledWith({ bucket_id: "b-client", revision: "r1", item_id: "c1", request_id: "scout-approve-b-client-c1", user_approved: true });
  });

  describe("Approve on a row whose host proposal is pending but already stale on the host", () => {
    const fakePc = (propState: string) => {
      const prop = makeProposal({ id: "sp1", item_id: "c1", bucket_id: "b-client", state: propState as never });
      return {
        sample: false, available: true, loading: false, retrying: false, loaded: true, proposals: [prop], history: [], pendingCount: 0,
        byItem: (id: string) => (id === "c1" ? prop : undefined), card: () => ({ busy: false, stale: false, polling: false }), batch: () => undefined,
        approve: vi.fn(async () => true), result: () => undefined, ignore: vi.fn(async () => true), notNow: vi.fn(async () => true), approveAll: vi.fn(async () => {}), undo: vi.fn(),
        reload: vi.fn(async () => {}),
      };
    };
    const renderWith = (propState: string) => {
      const state = { ...testState, sample: false, buckets: { ...testState.buckets, buckets: testState.buckets.buckets.map(b => (b.id === "b-client" ? { ...b, steps: [{ id: "s1", kind: "archive" as const, label: "Archive" }] } : b)) } };
      const runItem = vi.fn(async () => ({ proposal: { id: "p2", state: "executed", results: [{ step_id: "s1", state: "executed" }] } }));
      const runApi = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b-client", current_revision: "r1" }] })), runItem } as never;
      const pc = fakePc(propState);
      const onDecision = vi.fn();
      render(<InflowCheck state={state} now={NOW} check={testCheck} runApi={runApi} proposals={pc as never} onOpenItem={vi.fn()} onDecision={onDecision} onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />);
      return { pc, runItem, onDecision, row: within(within(screen.getByTestId("group-b-client|w-lc")).getByTestId("proposal-row-sp1")) };
    };
    it("a pending proposal the host refuses as stale: Approve runs the bucket's current steps for this email (user_approved, stable request id)", async () => {
      const { pc, runItem, onDecision } = renderWith("pending");
      pc.approve.mockImplementation(async () => false);
      (pc as { result: unknown }).result = () => ({ error: "Bucket changed since this was proposed; review the current rule" });
      // The row's own Approve goes straight to the proposal controller; the group's bulk Approve is the path through `decide`.
      const g = within(screen.getByTestId("group-b-client|w-lc"));
      fireEvent.click(g.getByRole("checkbox", { name: "Select all" }));
      fireEvent.click(g.getByRole("button", { name: "Approve (1)" }));
      await waitFor(() => expect(onDecision).toHaveBeenCalledWith("c1", "approve"));
      expect(pc.approve).toHaveBeenCalledWith("sp1");
      expect(runItem).toHaveBeenCalledExactlyOnceWith({ bucket_id: "b-client", revision: "r1", item_id: "c1", request_id: approveRequestId("b-client", "c1"), user_approved: true });
    });
    it("pending proposal: Approve still goes through pc.approve", async () => {
      const { pc, runItem, row } = renderWith("pending");
      fireEvent.click(row.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(pc.approve).toHaveBeenCalledWith("sp1"));
      expect(runItem).not.toHaveBeenCalled();
    });
  });

  it("bulk Approve on a proposal-less row in a Training bucket: executed result is not reported as failed", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const state = { ...testState, sample: false, buckets: { ...testState.buckets, buckets: testState.buckets.buckets.map(b => (b.id === "b-client" ? { ...b, steps: [{ id: "s1", kind: "archive" as const, label: "Archive" }] } : b)) } };
    const runItem = vi.fn(async () => ({ proposal: { id: "p", state: "executed", results: [{ step_id: "s1", state: "executed" }] } }));
    const runApi = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b-client", current_revision: "r1" }] })), runItem } as never;
    const onDecision = vi.fn();
    render(<InflowCheck state={state} now={NOW} check={testCheck} runApi={runApi} onOpenItem={vi.fn()} onDecision={onDecision} onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />);
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    fireEvent.click(g.getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(g.getByRole("button", { name: "Approve (1)" }));
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toBe("Approved 1 of 1"));
    expect(screen.getByTestId("bulk-progress").textContent).not.toMatch(/failed/);
    expect(runItem).toHaveBeenCalledWith(expect.objectContaining({ item_id: "c1", user_approved: true }));
    expect(onDecision).toHaveBeenCalledWith("c1", "approve");
    expect(err).not.toHaveBeenCalled();
  });

  const archiveState = () => ({ ...testState, sample: false, buckets: { ...testState.buckets, buckets: testState.buckets.buckets.map(b => (b.id === "b-client" ? { ...b, steps: [{ id: "s1", kind: "archive" as const, label: "Archive" }] } : b)) } });
  const bulkApprove = (state: ReturnType<typeof archiveState>, runItem: unknown, runStatus?: unknown) => {
    const runApi = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b-client", current_revision: "r1" }] })), runItem, runStatus } as never;
    const onDecision = vi.fn();
    render(<InflowCheck state={state} now={NOW} check={testCheck} runApi={runApi} onOpenItem={vi.fn()} onDecision={onDecision} onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />);
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    fireEvent.click(g.getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(g.getByRole("button", { name: "Approve (1)" }));
    return { g, onDecision };
  };

  it("bulk banner appends the failure reason once when every failure shares it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const runItem = vi.fn(async () => ({ proposal: { id: "p", state: "failed", results: [{ step_id: "s1", state: "failed", error: "Feed summary failed: quota exceeded" }] } }));
    bulkApprove(archiveState(), runItem);
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toBe("Approved 0 of 1, 1 failed: Steven Hyde wants pilot pricing. Reason: Feed summary failed: quota exceeded"));
  });

  it("bulk Approve: a skill step still running is counted separately, not as a failure, and the row finishes when the proposal does", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const running = { id: "p9", state: "executing", actions: [{ step_id: "s1", kind: "use_skill", args: { skill: "summarise" } }], results: [{ step_id: "s1", state: "running", evidence: { thread: "t" } }] };
    const runItem = vi.fn(async () => ({ proposal: running }));
    const runStatus = vi.fn(async () => ({ proposal: { id: "p9", state: "executed", results: [{ step_id: "s1", state: "executed" }] }, run: null }));
    const { g, onDecision } = bulkApprove(archiveState(), runItem, runStatus);
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toBe("Approved 0 of 1, 1 still running"));
    expect(screen.getByTestId("bulk-progress").getAttribute("role")).toBe("status");
    expect(within(g.getByTestId("review-row-c1")).getByRole("status").textContent).toBe("Running: summarise\u2026");
    expect(err).not.toHaveBeenCalled();
    await waitFor(() => expect(onDecision).toHaveBeenCalledWith("c1", "approve"), { timeout: 4000 });
    await waitFor(() => expect(within(g.getByTestId("review-row-c1")).getByRole("status").textContent).toBe("Approved"));
  });

  it("Skip calls onDecision ignore, and the title opens the item with the queue", async () => {
    const p = setup();
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    fireEvent.click(within(g.getByTestId("review-row-c1")).getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(p.onDecision).toHaveBeenCalledWith("c1", "ignore"));
    fireEvent.click(g.getByRole("button", { name: "Steven Hyde wants pilot pricing" }));
    expect(p.onOpenItem).toHaveBeenCalledWith({ itemId: "c1", queue: ["c1", "c2", "g1", "g2"] });
  });

  it("an item decided elsewhere keeps its row and shows the outcome; the count drops", () => {
    const p = setup();
    expect(screen.getByRole("button", { name: "Steven Hyde wants pilot pricing" })).toBeTruthy();
    p.rerender({ ...testCheck, decisions: [{ itemId: "c1", action: "approve", at: NOW }] });
    const row = within(screen.getByTestId("review-row-c1"));
    expect(row.getByRole("status").textContent).toBe("Approved");
    expect(row.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByText("3 left to check")).toBeTruthy();
  });

  it("select all shows Approve (N) / Skip (N) / Not this bucket (N) and Approve (N) decides every selected row", async () => {
    const p = setup();
    const g = within(screen.getByTestId("group-b-client|w-lc"));
    expect(g.queryByRole("button", { name: /Approve \(/ })).toBeNull();
    fireEvent.click(g.getByRole("checkbox", { name: "Select all" }));
    expect(g.getByRole("button", { name: "Skip (1)" })).toBeTruthy();
    expect(g.getByRole("button", { name: "Not this bucket (1)" })).toBeTruthy();
    fireEvent.click(g.getByRole("button", { name: "Approve (1)" }));
    await waitFor(() => expect(screen.getByTestId("bulk-progress").textContent).toBe("Approved 1 of 1"));
    expect(p.onDecision).toHaveBeenCalledWith("c1", "approve");
  });

  describe("Not this bucket", () => {
    function Stateful({ onMove }: { onMove?: (id: string, from: string, to: string | null) => Promise<string | undefined> }) {
      const [state, dispatch] = useReducer(reduce, testState as ScoutState);
      const move = async (itemId: string, fromBucketId: string, toBucketId: string | null) => {
        const err = await onMove?.(itemId, fromBucketId, toBucketId);
        if (!err) dispatch({ type: "move_item", itemId, fromBucketId, toBucketId, at: NOW });
        return err;
      };
      return <>
        <InflowCheck state={state} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onMoveItem={move} onOpenBucket={vi.fn()} onEditBucket={vi.fn()} onFinish={vi.fn()} />
        <pre data-testid="dump">{JSON.stringify({ bkt: state.buckets.buckets.map(b => ({ id: b.id, ex: b.examples })), c1: state.items.items.find(i => i.id === "c1")!.ownerBucketId })}</pre>
      </>;
    }
    const pick = async (row: HTMLElement, name: string) => {
      fireEvent.keyDown(within(row).getByRole("button", { name: "Not this bucket" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name }));
    };

    it("moves the email to another bucket's group and teaches both buckets", async () => {
      render(<Stateful />);
      await pick(screen.getByTestId("review-row-c1"), "Bug reports");
      await waitFor(() => expect(screen.queryByTestId("review-row-c1")).toBeNull());
      expect(screen.getByTestId("move-note").textContent).toBe('Moved "Steven Hyde wants pilot pricing" to Bug reports.');
      const dest = within(screen.getByTestId("group-b-bug|w-lc"));
      fireEvent.click(dest.getAllByRole("button")[0]!);
      expect(dest.getByRole("button", { name: "Steven Hyde wants pilot pricing" })).toBeTruthy();
      const dump = JSON.parse(screen.getByTestId("dump").textContent!);
      expect(dump.c1).toBe("b-bug");
      expect(dump.bkt.find((b: { id: string }) => b.id === "b-client").ex.negative).toContain("c1");
      expect(dump.bkt.find((b: { id: string }) => b.id === "b-bug").ex.positive).toContain("c1");
    });

    it("'No bucket' puts it under No bucket yet", async () => {
      render(<Stateful />);
      await pick(screen.getByTestId("review-row-c1"), "No bucket");
      await waitFor(() => expect(screen.queryByTestId("review-row-c1")).toBeNull());
      expect(within(screen.getByRole("region", { name: "No bucket yet" })).getByText("Steven Hyde wants pilot pricing")).toBeTruthy();
    });

    it("a move that fails stays on the row as an alert and the email does not move", async () => {
      render(<Stateful onMove={async () => "disk full"} />);
      await pick(screen.getByTestId("review-row-c1"), "Bug reports");
      await waitFor(() => expect(within(screen.getByTestId("review-row-c1")).getByRole("alert").textContent).toBe("Could not move this email: disk full"));
      expect(JSON.parse(screen.getByTestId("dump").textContent!).c1).toBe("b-client");
    });
  });

  it("expands a handled row to the step log", () => {
    const p = setup();
    const row = within(screen.getByTestId("handled-b-client"));
    fireEvent.click(row.getByRole("button", { name: /Client requests/ }));
    fireEvent.click(row.getByRole("button", { name: /How do I upload a file/ }));
    expect(row.getByText(/How this was handled · Bucket · Client requests/)).toBeTruthy();
    expect(row.getByText("01")).toBeTruthy();
    expect(row.getByText("Logged LC-409")).toBeTruthy();
    expect(row.getByText(/Off, so it closed itself/)).toBeTruthy();
    fireEvent.click(row.getByRole("button", { name: "View sent reply" }));
    expect(p.onOpenItem).toHaveBeenCalledWith({ itemId: "h3" });
    fireEvent.click(row.getByRole("button", { name: "Edit bucket rule" }));
    expect(p.onEditBucket).toHaveBeenCalledWith("b-client");
  });

  it("lists waiting items and finishes", () => {
    const p = setup();
    expect(within(screen.getByRole("region", { name: "Waiting on others" })).getAllByRole("button")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /Finish inflow/ }));
    expect(p.onFinish).toHaveBeenCalledTimes(1);
  });
});
