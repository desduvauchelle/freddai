import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InflowCheck } from "../inflow/InflowCheck";
import { NOW, testCheck, testState } from "../inflow/test-state";
import { makeProposal } from "../fixture-proposals";
import { ACTION_LABEL, ARCHIVED_ONLY, actionChain, actionLine, noteSummary, outcomeSummary, primaryLabel, snoozeUntil, STALE_BANNER, type ProposalView } from "./proposals-model";
import { testProposals } from "./test-proposals";
import { ProposalCall, ProposalRow } from "./ProposalParts";
import { useProposals, type ProposalsApi } from "./useProposals";

const noop = () => {};
function mockApi(pending: ProposalView[], over: Partial<ProposalsApi> = {}) {
  const api = {
    isAvailable: () => true,
    proposals: vi.fn(async (o?: { state?: string }) => ({ proposals: o?.state === "pending" ? pending.filter(p => p.state === "pending") : o?.state === "stale" ? pending.filter(p => p.state === "stale") : [] })),
    respond: vi.fn(async (id: string) => ({ proposal: { ...pending.find(p => p.id === id)!, state: "executing" as const } })),
    issueAction: vi.fn(async () => ({ issue: {} as never })),
    runStatus: vi.fn(async (id: string) => ({ proposal: { ...pending.find(p => p.id === id)!, state: "executing" as const }, run: null })),
    ...over,
  };
  return api as typeof api & ProposalsApi;
}
function Harness({ api, sample, fixture, state = testState, onResolved }: { api: ProposalsApi; sample?: boolean; fixture?: ProposalView[]; state?: typeof testState; onResolved?: (i: string, a: string) => void }) {
  const pc = useProposals({ api, sample, fixture, now: () => NOW, onResolved: onResolved as never });
  return <InflowCheck state={state} now={NOW} check={testCheck} proposals={pc} onOpenItem={noop} onDecision={noop} onOpenBucket={noop} onEditBucket={noop} onFinish={noop} />;
}
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
async function setup(api: ProposalsApi, extra: Partial<Parameters<typeof Harness>[0]> = {}) {
  render(<Harness api={api} {...extra} />);
  await flush();
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("proposal model", () => {
  it("labels the primary button from the actions", () => {
    const [c1, c2] = testProposals();
    expect(primaryLabel(c1!.actions)).toBe("Approve & send");
    expect(primaryLabel([{ ...c2!.actions[1]!, kind: "add_crm", tool: "HubSpot" }])).toBe("Approve");
  });
  it("formats the action row and tomorrow 9am", () => {
    expect(actionLine(testProposals()[0]!.actions[0]!)).toBe("s1 · Gmail send · you@livecase.example → steven.hyde@boisestate.example");
    const until = new Date(snoozeUntil(NOW));
    expect([until.getDate(), until.getHours(), until.getMinutes()]).toEqual([17, 9, 0]);
  });
});

describe("proposals in the inflow check", () => {
  it("each email row shows the proposal's action chain and its stop reason as 'Needs you'; the free-text call is gone", async () => {
    await setup(mockApi(testProposals()));
    const row = within(screen.getByTestId("proposal-row-p-c1"));
    expect(row.getByTestId("action-chain").textContent).toBe("send_reply → Log");
    expect(row.getByTestId("needs-you").textContent).toBe("Needs you: a quote over $1,000 needs your OK");
    expect(within(screen.getByTestId("group-b-client|w-lc")).getByTestId("do-line").textContent).toBe("For each: send_reply → Log");
    expect(screen.queryByText("Send the pilot quote and log it in the CRM.")).toBeNull();
    expect(row.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("the proposal card still lists actions, badges, evidence, reasons and seen count", () => {
    render(<ProposalCall proposal={testProposals()[0]!} card={{ busy: false, stale: false, polling: false }} />);
    const call = within(screen.getByTestId("proposal-call"));
    expect(call.getByText("s1 · Gmail send · you@livecase.example → steven.hyde@boisestate.example")).toBeTruthy();
    expect(call.getAllByTestId("support-badge").map(b => b.textContent)).toEqual(["Enforced", "Internal"]);
    expect(call.getByText(/Can you send pilot pricing/)).toBeTruthy();
    expect(call.getByTestId("seen").textContent).toBe("seen 3×");
    expect(call.getByTestId("stop-reason").textContent).toContain("a quote over $1,000 needs your OK");
  });

  it("shows 'Needs you' for unsupported actions and the held reason", () => {
    const p = testProposals()[1]!;
    render(<ProposalCall proposal={p} card={{ busy: false, stale: false, polling: false }} />);
    expect(screen.getAllByTestId("support-badge").map(b => b.textContent)).toEqual(["Enforced", "Needs you"]);
    expect(screen.getByTestId("held-reason").textContent).toContain("Recipient is outside your domain");
    expect(screen.queryByTestId("seen")).toBeNull();
  });

  it("approve responds, then polls run status every 2s until a terminal state and shows per-step states", async () => {
    const pending = testProposals();
    const done = { ...pending[0]!, state: "executed" as const, results: [{ step_id: "s1", claim_id: "c", state: "executed" }, { step_id: "s2", claim_id: null, state: "held" }] };
    const runStatus = vi.fn()
      .mockResolvedValueOnce({ proposal: { ...pending[0]!, state: "executing" }, run: null })
      .mockResolvedValue({ proposal: done, run: null });
    const onResolved = vi.fn();
    const api = mockApi(pending, { runStatus });
    await setup(api, { onResolved });
    fireEvent.click(within(screen.getByTestId("proposal-row-p-c1")).getByRole("button", { name: "Approve" }));
    await flush();
    expect(api.respond).toHaveBeenCalledWith("p-c1", "approve");
    expect(runStatus).not.toHaveBeenCalled();
    await flush(2000);
    expect(runStatus).toHaveBeenCalledTimes(1);
    await flush(2000);
    expect(runStatus).toHaveBeenCalledTimes(2);
    expect(onResolved).toHaveBeenCalledWith("c1", "approve");
    await flush(10_000);
    expect(runStatus).toHaveBeenCalledTimes(2);
  });

  it("a running approval shows Running… on the row", async () => {
    const pending = testProposals();
    const executing = { ...pending[0]!, state: "executing" as const };
    const api = mockApi(pending, { respond: vi.fn(async () => ({ proposal: executing })) as never });
    await setup(api);
    fireEvent.click(within(screen.getByTestId("proposal-row-p-c1")).getByRole("button", { name: "Approve" }));
    await flush();
    expect(within(screen.getByTestId("proposal-row-p-c1")).getByRole("status").textContent).toBe("Running…");
  });

  it("stale error disables the buttons and shows the banner", async () => {
    const api = mockApi(testProposals(), { respond: vi.fn(async () => { throw new Error("Bucket changed since this was proposed; review the current rule"); }) as never });
    await setup(api);
    const g = within(screen.getByTestId("proposal-row-p-c1"));
    fireEvent.click(g.getByRole("button", { name: "Approve" }));
    await flush();
    expect(g.getByText(STALE_BANNER)).toBeTruthy();
    for (const name of ["Approve", "Skip"]) expect(g.getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
  });

  it("other errors stay inline and the card remains actionable", async () => {
    const api = mockApi(testProposals(), { respond: vi.fn(async () => { throw new Error("host offline"); }) as never });
    await setup(api);
    const g = within(screen.getByTestId("proposal-row-p-c1"));
    fireEvent.click(g.getByRole("button", { name: "Approve" }));
    await flush();
    expect(g.getByText("host offline")).toBeTruthy();
    expect(g.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
  });

  it("Ignore rejects the proposal", async () => {
    const api = mockApi(testProposals());
    const onResolved = vi.fn();
    await setup(api, { onResolved });
    fireEvent.click(within(screen.getByTestId("proposal-row-p-c1")).getByRole("button", { name: "Skip" }));
    await flush();
    expect(api.respond).toHaveBeenCalledWith("p-c1", "reject");
    expect(onResolved).toHaveBeenCalledWith("c1", "ignore");
  });

  it("renders a compact card for a proposal whose item is missing, with its evidence", async () => {
    await setup(mockApi(testProposals()));
    const o = within(screen.getByTestId("orphan-p-ghost"));
    expect(o.getByText(/item gone-1 is not in the inbox file/)).toBeTruthy();
    expect(o.getByText(/I cannot log in/)).toBeTruthy();
  });

  it("sample data: Approve is a no-op with a Sample data toast", async () => {
    const api = mockApi([]);
    await setup(api, { sample: true, fixture: testProposals() });
    fireEvent.click(within(screen.getByTestId("proposal-row-p-c1")).getByRole("button", { name: "Approve" }));
    await flush();
    expect(api.respond).not.toHaveBeenCalled();
    expect(api.proposals).not.toHaveBeenCalled();
    expect(screen.getByTestId("proposal-toast").textContent).toContain("Sample data");
  });

  it("surfaces a load failure instead of hiding it", async () => {
    const api = mockApi([], { proposals: vi.fn(async () => { throw new Error("tunnel down"); }) as never });
    await setup(api);
    expect(screen.getByRole("alert").textContent).toContain("Could not load proposals: tunnel down");
  });
});

describe("training rows, outcomes and undo", () => {
  const act1 = (step_id: string, kind: string): ProposalView["actions"][number] => ({ step_id, kind, tool: `services_gmail_${kind}`, support: "enforced", account: "me@gmail.example", destination: null, args: {}, args_hash: `h-${step_id}` });
  const mailProposals = (): ProposalView[] => [makeProposal({ id: "p-c1", item_id: "c1", actions: [act1("s1", "unsubscribe"), act1("s2", "archive")] })];
  function TrainingHarness({ api }: { api: ProposalsApi }) {
    const pc = useProposals({ api, now: () => NOW });
    return <InflowCheck state={testState} now={NOW} check={testCheck} proposals={pc} trainingBucketIds={new Set(["b-client"])} onUndo={id => void pc.undo(id).catch(() => {})}
      onOpenItem={noop} onDecision={noop} onOpenBucket={noop} onEditBucket={noop} onFinish={noop} />;
  }
  const row = () => within(screen.getByTestId("proposal-row-p-c1"));
  const approveWith = async (api: ProposalsApi) => {
    render(<TrainingHarness api={api} />);
    await flush();
    fireEvent.click(row().getByRole("button", { name: "Approve" }));
    await flush();
  };

  it("lists each proposal with its action chain, title and Approve / Skip / Not this bucket", async () => {
    render(<TrainingHarness api={mockApi(mailProposals())} />);
    await flush();
    const training = within(screen.getByRole("region", { name: "Baby monitor" }));
    expect(training.getByTestId("proposal-row-p-c1")).toBeTruthy();
    expect(row().getByTestId("action-chain").textContent).toBe("Unsubscribe → Archive");
    expect(row().getByRole("button", { name: "Steven Hyde wants pilot pricing" })).toBeTruthy();
    for (const name of ["Approve", "Skip", "Not this bucket"]) expect(row().getByRole("button", { name })).toBeTruthy();
  });

  it("executed proposal shows Done · Undo; Undo calls scout_auto_undo and shows Restored to inbox", async () => {
    const executed = { ...mailProposals()[0]!, state: "executed" as const, undoable: true, results: [{ step_id: "s1", claim_id: "c", state: "executed" }, { step_id: "s2", claim_id: "d", state: "executed" }] };
    const undo = vi.fn(async () => ({ proposal: { ...executed, state: "undone" as const, undone_at: NOW }, undone: ["s2"], irreversible: ["s1"] }));
    await approveWith(mockApi(mailProposals(), { respond: vi.fn(async () => ({ proposal: executed })) as never, undo }));
    expect(row().getByText(/Unsubscribed · Archived ·/)).toBeTruthy();
    const btn = row().getByRole("button", { name: "Undo" });
    expect(btn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(btn);
    await flush();
    expect(undo).toHaveBeenCalledWith("p-c1");
    expect(row().getByText("Restored to inbox")).toBeTruthy();
  });

  it("Undo is disabled with \"Unsubscribe can't be undone\" when the host says nothing is reversible", async () => {
    const executed = { ...mailProposals()[0]!, actions: [act1("s1", "unsubscribe")], state: "executed" as const, undoable: false, results: [{ step_id: "s1", claim_id: "c", state: "executed" }] };
    await approveWith(mockApi(mailProposals(), { respond: vi.fn(async () => ({ proposal: executed })) as never }));
    const btn = row().getByRole("button", { name: "Undo" });
    expect(btn.hasAttribute("disabled")).toBe(true);
    expect(btn.getAttribute("title")).toBe("Unsubscribe can't be undone");
  });

  it("failed proposal shows the host's step error in red", async () => {
    const failed = { ...mailProposals()[0]!, state: "failed" as const, results: [{ step_id: "s1", claim_id: "c", state: "failed", error: "No unsubscribe link in the headers" }] };
    await approveWith(mockApi(mailProposals(), { respond: vi.fn(async () => ({ proposal: failed })) as never }));
    expect(row().getByText("Failed")).toBeTruthy();
    expect(row().getByRole("alert").textContent).toBe("No unsubscribe link in the headers");
    expect(row().queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("shows a failed row's error once even when the row-level error wraps the step error", () => {
    const e = "Page did not confirm unsubscribe. Email unsubscribe failed: composio: GMAIL_SEND_EMAIL -> HTTP 200";
    const failed = { ...mailProposals()[0]!, state: "failed" as const, results: [{ step_id: "s1", claim_id: "c", state: "failed", error: e }] };
    const controller = { card: () => ({ busy: false }), approve: vi.fn(), ignore: vi.fn() };
    render(<ul><ProposalRow proposal={failed} controller={controller as never} title="t" error={`Unsubscribe failed: ${e}`} /></ul>);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    cleanup();
  });

  it("an undo the host refuses stays visible as an error", async () => {
    const executed = { ...mailProposals()[0]!, state: "executed" as const, undoable: true, results: [] };
    const undo = vi.fn(async () => { throw new Error("Gmail refused: HTTP 403"); });
    await approveWith(mockApi(mailProposals(), { respond: vi.fn(async () => ({ proposal: executed })) as never, undo: undo as never }));
    fireEvent.click(row().getByRole("button", { name: "Undo" }));
    await flush();
    expect(row().getByRole("alert").textContent).toContain("Could not undo: Gmail refused: HTTP 403");
  });
});

describe("update_note proposals", () => {
  const a = { ...testProposals()[0]!.actions[0]!, step_id: "s9", kind: "update_note", tool: "Scout", args: { note_markdown: "x", note_summary: "Added picture day" } };
  it("labels the kind and exposes the note summary", () => {
    expect(ACTION_LABEL.update_note).toBe("Update note");
    expect(actionChain({ actions: [a] })).toBe("Update note");
    expect(noteSummary(a)).toBe("Added picture day");
    expect(noteSummary({ ...a, kind: "archive" })).toBeUndefined();
  });
  it("shows the summary in the proposal card", () => {
    const p = { ...testProposals()[0]!, actions: [a] };
    render(<ProposalCall proposal={p} card={{ busy: false, stale: false, polling: false }} />);
    expect(screen.getByTestId("note-summary").textContent).toContain("Added picture day");
  });
});

describe("use_skill proposals", () => {
  const base = testProposals()[0]!;
  const a = { ...base.actions[0]!, step_id: "k1", kind: "use_skill", tool: null, account: null, destination: null, args: { skill: "tone" } };
  const withResult = (state: string, extra: Record<string, unknown> = {}): ProposalView => ({ ...base, state: "executing", actions: [a], results: [{ step_id: "k1", claim_id: null, state, evidence: { thread: "th-1" }, ...extra }] });
  const card = { busy: false, stale: false, polling: false };
  it("labels the kind and shows the skill name", () => {
    expect(ACTION_LABEL.use_skill).toBe("Use skill");
    expect(actionChain({ actions: [a] })).toBe("Use skill");
    expect(actionLine(a)).toBe("Skill: tone");
  });
  it("shows the waiting label instead of Running while the skill thread awaits approval", () => {
    render(<ProposalCall proposal={withResult("running", { awaiting_approval: true })} card={card} onOpenThread={vi.fn()} />);
    const log = screen.getByTestId("proposal-step-log");
    expect(log.textContent).toContain("Waiting for your OK in the skill thread");
    expect(log.textContent).not.toContain("Running");
  });
  it("shows a running skill row with an Open thread button", () => {
    const onOpenThread = vi.fn();
    render(<ProposalCall proposal={withResult("running")} card={card} onOpenThread={onOpenThread} />);
    const log = screen.getByTestId("proposal-step-log");
    expect(log.textContent).toContain("Skill: tone");
    expect(log.textContent).toContain("Running");
    fireEvent.click(within(log).getByRole("button", { name: "Open thread" }));
    expect(onOpenThread).toHaveBeenCalledWith("th-1");
  });
  it("shows the error when the skill failed, and the thread id as text without a handler", () => {
    render(<ProposalCall proposal={withResult("failed", { error: "skill crashed" })} card={card} />);
    expect(screen.getByRole("alert").textContent).toContain("skill crashed");
    expect(screen.getByTestId("skill-thread-id").textContent).toContain("th-1");
  });
  it("clamps a long failure reason to one line and keeps the full text in the tooltip", () => {
    const long = "Page did not confirm unsubscribe or offer a single supported unsubscribe action (it asked for: Find concerts, Yes, unsubscribe me, Your Privacy Choices)";
    render(<ProposalCall proposal={withResult("failed", { error: long })} card={card} />);
    const el = screen.getByRole("alert");
    expect(el.className).toContain("prp-error-clamp");
    expect(el.getAttribute("title")).toBe(long);
  });
});

describe("outcomeSummary", () => {
  const acts = [{ step_id: "s1", kind: "unsubscribe" }, { step_id: "s2", kind: "archive" }] as never;
  it("an executed run names every step that ran", () => {
    expect(outcomeSummary({ actions: acts, results: [{ step_id: "s1", claim_id: "a", state: "executed" }, { step_id: "s2", claim_id: "b", state: "executed" }] })).toBe("Unsubscribed · Archived");
  });
  it("a partial run says what ran, then the exact reason of what failed", () => {
    expect(outcomeSummary({ actions: acts, results: [{ step_id: "s1", claim_id: null, state: "failed", error: "No unsubscribe link in this email" }, { step_id: "s2", claim_id: "b", state: "executed" }] })).toBe("Archived · Unsubscribe failed: No unsubscribe link in this email");
  });
  it("an email with no unsubscribe link that was archived anyway reads as one calm line, not a failure", () => {
    expect(outcomeSummary({ actions: acts, results: [{ step_id: "s1", claim_id: null, state: "skipped", error: ARCHIVED_ONLY }, { step_id: "s2", claim_id: "b", state: "executed" }] })).toBe("No unsubscribe link \u2014 archived only · Archived");
  });
  it("skipped and unsupported steps are not reported as done", () => {
    expect(outcomeSummary({ actions: acts, results: [{ step_id: "s1", claim_id: null, state: "failed", error: "boom" }, { step_id: "s2", claim_id: null, state: "skipped" }] })).toBe("Unsubscribe failed: boom · Archive not run");
  });
});
