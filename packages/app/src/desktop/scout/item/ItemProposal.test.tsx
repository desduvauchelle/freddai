import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@freddai/shared/agent/client", () => ({ launchThread: vi.fn(), queueMessage: vi.fn(), respond: vi.fn(), stop: vi.fn() }));
vi.mock("@freddai/shared/agent/useFreddaiSnapshot", () => ({ useFreddaiSnapshot: () => ({ db: null, error: null, refresh: async () => {} }) }));
import { ItemThreadPanel } from "./ItemThreadPanel";
import { bucket, emailItem, NOW, source, testItems, workspace } from "./test-items";
import { makeProposal, sendAction, logAction } from "../fixture-proposals";
import { useProposals, type ProposalsApi } from "../proposals/useProposals";

afterEach(cleanup);
const itemsById = Object.fromEntries(Object.values(testItems).map(i => [i.id, i]));
const proposal = makeProposal({ id: "p1", item_id: emailItem.id, actions: [sendAction("s1", "denis@livecase.com", "steven@boise.example"), logAction("s2", "Lucy CRM")], results: [{ step_id: "s1", claim_id: null, state: "uncertain" }], state: "executing" });
const pending = { ...proposal, state: "pending" as const, results: [] };

function Panel({ p, api }: { p: typeof proposal; api: ProposalsApi }) {
  const fixture = useMemo(() => [p], [p]);
  const proposals = useProposals({ api, sample: true, fixture });
  return <ItemThreadPanel item={emailItem} bucket={bucket} source={source} workspace={workspace} agentLabel="Claude" context={{ itemId: emailItem.id, queue: [emailItem.id] }} itemsById={itemsById} now={NOW}
    onClose={vi.fn()} onNavigate={vi.fn()} onDecision={vi.fn()} onToggleFollowThrough={vi.fn()} onDraftChange={vi.fn()} onThreadStarted={vi.fn()} onAction={vi.fn()}
    chat={{ accounts: [{ id: "a", name: "Claude", provider: "claude" }], defaultAccount: "a" }} proposals={proposals} />;
}
const api = { isAvailable: () => true, proposals: vi.fn(), respond: vi.fn(), issueAction: vi.fn(), runStatus: vi.fn() } as unknown as ProposalsApi;

describe("item panel with a host proposal", () => {
  it("shows the host step log and exact targets above the draft, and the decision bar uses the host label", () => {
    render(<Panel p={pending} api={api} />);
    const left = screen.getByRole("region", { name: "Original" });
    expect(within(left).getByTestId("proposal-step-log")).toBeTruthy();
    const targets = within(left).getByTestId("proposal-targets");
    expect(targets.textContent).toContain("denis@livecase.com");
    expect(targets.textContent).toContain("steven@boise.example");
    expect(targets.compareDocumentPosition(within(left).getByRole("region", { name: "Draft" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const bar = screen.getByRole("group", { name: "Decision" });
    expect(within(bar).getByRole("button", { name: "Approve & send" })).toBeTruthy();
    expect(within(bar).queryByText(/My call:/)).toBeNull();
  });

  it("per-step states come from the host results", () => {
    render(<Panel p={proposal} api={api} />);
    const log = within(screen.getByRole("region", { name: "Original" })).getByTestId("proposal-step-log");
    expect(within(log).getByText("Uncertain")).toBeTruthy();
    expect(within(log).getByText("Waiting")).toBeTruthy();
  });

  it("Approve in sample mode shows the Sample data toast and calls nothing", async () => {
    render(<Panel p={pending} api={api} />);
    await act(async () => { fireEvent.click(within(screen.getByRole("group", { name: "Decision" })).getByRole("button", { name: "Approve & send" })); });
    expect(screen.getByTestId("proposal-toast").textContent).toContain("Sample data");
    expect(api.respond).not.toHaveBeenCalled();
  });
});
