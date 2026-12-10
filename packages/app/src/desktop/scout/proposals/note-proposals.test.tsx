import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InflowInbox } from "../inflow/InflowInbox";
import { NOW, testCheck, testState } from "../inflow/test-state";
import { applyDecision } from "../scout-reducer";
import { makeProposal } from "../fixture-proposals";
import { toCheckCount } from "../overview/overview-model";
import type { ScoutAuto } from "../buckets/auto-model";
import type { ActionPreview } from "../auto-api";
import { isNoteProposal, noteProposalContent, orphanProposals, type ProposalView } from "./proposals-model";
import { useProposals, type ProposalsApi } from "./useProposals";
import { buildActivity } from "../activity/activity-model";
import { notePassView } from "../rules/run-log-model";
import { deriveScoutNotifications, nextSnapshot, proposalFacts } from "../notify/derive-scout-notifications";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../notifications/notifications";

const noteAction = (md = "- 2026-11-16 · Pilot signed", summary = "1 fact added"): ActionPreview =>
  ({ step_id: "n1", kind: "update_note", tool: null, support: "internal", account: null, destination: null, args: { note_markdown: md, note_summary: summary }, args_hash: "h" });
const noteProposal = (over: Partial<ProposalView> = {}): ProposalView =>
  makeProposal({ id: "pn1", item_id: "note:note-b-client-n1", bucket_id: "b-client", actions: [noteAction()], held_reason: "Training: waits for your approval", evidence: [{ source: "note pass", text: "1 fact added" }], ...over });

const auto = { loaded: true, canActivate: true, refresh: async () => {}, activate: vi.fn(), pause: vi.fn(),
  buckets: { "b-client": { bucket_id: "b-client", name: "Client requests", mode: "training", paused: false, notes: [{ step_id: "n1", note_id: "note-b-client-n1", title: "Client digest", project_id: null, markdown: "- old fact", updated_at: 1 }] } } } as unknown as ScoutAuto;

function mockApi(pending: ProposalView[]) {
  const api = {
    isAvailable: () => true,
    proposals: vi.fn(async (o?: { state?: string }) => ({ proposals: o?.state === "pending" ? pending : [] })),
    respond: vi.fn(async (id: string, decision: string) => ({ proposal: { ...pending.find(p => p.id === id)!, state: decision === "approve" ? "executed" as const : "rejected" as const } })),
    issueAction: vi.fn(async () => ({ issue: {} as never })), runStatus: vi.fn(),
  };
  return api as typeof api & ProposalsApi;
}
function Harness({ api, onResolved }: { api: ProposalsApi; onResolved?: (i: string, a: string) => void }) {
  const pc = useProposals({ api, now: () => NOW, onResolved: onResolved as never });
  return <InflowInbox state={testState} now={NOW} check={testCheck} proposals={pc} auto={auto} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />;
}
const flush = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); });

describe("a pending note:<id> proposal in the to-check list", () => {
  it("shows under its bucket's group as 'Note update proposed: <note name>' with the proposed text, and approves through the respond API", async () => {
    const api = mockApi([noteProposal()]);
    render(<Harness api={api} />);
    await flush();
    const group = within(screen.getByTestId("inbox-section-b-client"));
    const row = within(group.getByTestId("note-proposal-pn1"));
    expect(row.getByText("Note update proposed: Client digest")).toBeTruthy();
    expect(row.getByTestId("note-proposal-summary").textContent).toBe("1 fact added");
    expect(row.getByTestId("note-proposal-before").textContent).toBe("- old fact");
    expect(row.getByTestId("note-proposal-after").textContent).toBe("- 2026-11-16 · Pilot signed");
    expect(row.getByTestId("held-reason").textContent).toContain("Training: waits for your approval");
    fireEvent.click(row.getByRole("button", { name: "Approve note update: Client digest" }));
    await flush();
    expect(api.respond).toHaveBeenCalledWith("pn1", "approve");
  });
  it("Reject calls respond(reject) and removes the row", async () => {
    const api = mockApi([noteProposal()]);
    render(<Harness api={api} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Reject note update: Client digest" }));
    await flush();
    expect(api.respond).toHaveBeenCalledWith("pn1", "reject");
    expect(screen.queryByTestId("note-proposal-pn1")).toBeNull();
  });
  it("is not part of the group's bulk Approve (N): the count is the same with and without it", async () => {
    const without = mockApi([]);
    render(<Harness api={without} />);
    await flush();
    const label = within(screen.getByTestId("inbox-section-b-client")).getByRole("button", { name: /^Approve \(\d+\)$/ }).textContent;
    cleanup();
    render(<Harness api={mockApi([noteProposal()])} />);
    await flush();
    expect(within(screen.getByTestId("inbox-section-b-client")).getByRole("button", { name: /^Approve \(\d+\)$/ }).textContent).toBe(label);
  });
  it("a bucket with no email rows still gets a group for its note proposal", async () => {
    const bucket = testState.buckets.buckets.find(b => b.id === "b-bug")!;
    const empty = { ...testState, items: { ...testState.items, items: testState.items.items.filter(i => i.ownerBucketId !== "b-bug") } };
    const api = mockApi([noteProposal({ id: "pn2", bucket_id: "b-bug", item_id: "note:note-b-bug-n1" })]);
    function H() { const pc = useProposals({ api, now: () => NOW }); return <InflowInbox state={empty} now={NOW} check={testCheck} proposals={pc} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} />; }
    render(<H />);
    await flush();
    const group = within(screen.getByTestId("inbox-section-b-bug"));
    expect(group.getByText(`Note update proposed: ${bucket.name}`)).toBeTruthy();
  });
  it("an approve error is shown on the row, never swallowed", async () => {
    const api = mockApi([noteProposal()]);
    api.respond.mockRejectedValueOnce(new Error("The note changed since this was proposed"));
    render(<Harness api={api} />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Approve note update: Client digest" }));
    await flush();
    expect(screen.getByText(/changed since this was proposed|rule changed/)).toBeTruthy();
  });
});

describe("counts and lookups with a note:<id> proposal", () => {
  const pending = [noteProposal()];
  it("is counted once in the to-check number, and a refreshed proposal (same id) does not count twice", () => {
    const base = toCheckCount(testState, []);
    expect(toCheckCount(testState, pending)).toBe(base + 1);
    expect(toCheckCount(testState, [...pending, noteProposal({ actions: [noteAction("- newer")] })])).toBe(base + 1);
  });
  it("has no inbox item: the reducer ignores a decision on it and the orphan helper lists it", () => {
    expect(applyDecision(testState, "note:note-b-client-n1", "approve", NOW)).toBe(testState);
    expect(isNoteProposal(pending[0]!)).toBe(true);
    expect(isNoteProposal(makeProposal({ id: "e", item_id: "c1", actions: [noteAction()] }))).toBe(false);
    expect(orphanProposals(pending, new Set(testState.items.items.map(i => i.id)), new Set())).toHaveLength(1);
    expect(noteProposalContent(pending[0]!)).toMatchObject({ stepId: "n1", markdown: "- 2026-11-16 · Pilot signed", summary: "1 fact added" });
  });
  it("notifications: a refreshed same-id note proposal is not new; a new one says 'note update'", () => {
    const S = DEFAULT_NOTIFICATION_SETTINGS;
    const input = (ps: ProposalView[]) => ({ ready: true, ...proposalFacts(ps), services: [], bucketNames: { "b-client": "Client requests" } });
    const s0 = nextSnapshot(null, input([]));
    const s1 = nextSnapshot(s0, input([noteProposal()]));
    const first = deriveScoutNotifications(s0, s1, S);
    expect(first).toHaveLength(1);
    expect(first[0]!.body).toBe("1 note update waiting for approval in Client requests");
    const s2 = nextSnapshot(s1, input([noteProposal({ actions: [noteAction("- refreshed text")] })]));
    expect(deriveScoutNotifications(s1, s2, S)).toEqual([]);
  });
});

describe("activity and run log state for a note pass awaiting approval", () => {
  const pass = { thread: "t1", bucket_id: "b-client", step_id: "n1", note_id: "note-b-client-n1", title: "Client digest", summary: "1 fact added", changed: false, restore_at: null, at: NOW, awaiting_approval: true, proposal_id: "pn1", held_reason: "Training: waits for your approval" };
  it("waiting for approval, not 'unchanged'; approved and rejected follow the proposal", () => {
    expect(notePassView(pass, [{ id: "pn1", state: "pending" }])).toMatchObject({ state: "waiting", text: expect.stringContaining("waiting for your approval") });
    expect(notePassView(pass, [{ id: "pn1", state: "pending" }]).text).not.toMatch(/unchanged/);
    expect(notePassView(pass, [{ id: "pn1", state: "executed" }]).state).toBe("approved");
    expect(notePassView(pass, [{ id: "pn1", state: "rejected" }]).state).toBe("rejected");
    expect(notePassView({ ...pass, awaiting_approval: undefined }).state).toBe("unchanged");
  });
  it("the Activity model lists the pass and the note proposal as waiting rows", () => {
    const rows = buildActivity({ proposals: [noteProposal()], passes: [pass], buckets: testState.buckets.buckets, items: testState.items.items, sources: testState.items.sources });
    const note = rows.find(r => r.kind === "note")!;
    expect(note.waiting).toBe(true);
    expect(note.subject).toContain("waiting for your approval");
    expect(note.steps[0]!.state).toBe("pending");
    const prop = rows.find(r => r.kind === "proposal")!;
    expect(prop.waiting).toBe(true);
    expect(prop.sender).toBe("Note update");
    expect(prop.subject).toBe("Proposed note update: 1 fact added");
  });
});
