import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FailedActions, failedActions } from "./FailedActions";
import { NOW, testState } from "./test-state";
import { makeProposal } from "../fixture-proposals";
import { useProposals, type ProposalsApi } from "../proposals/useProposals";
import type { ProposalView } from "../proposals/proposals-model";
import type { ActionPreview, Proposal } from "../auto-api";
import { todayFailures, startOfToday } from "./today-model";
import { deriveScoutNotifications, nextSnapshot, proposalFacts } from "../notify/derive-scout-notifications";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../notifications/notifications";
import { buildActivity } from "../activity/activity-model";

afterEach(() => { cleanup(); vi.useRealTimers(); });

const state = { ...testState, sample: false };
const acts: ActionPreview[] = [
  { step_id: "s1", kind: "unsubscribe", tool: null, support: "enforced", account: "you@x", destination: null, args: {}, args_hash: "h1" },
  { step_id: "s2", kind: "archive", tool: null, support: "enforced", account: "you@x", destination: null, args: {}, args_hash: "h2" },
];
const failedRes = (error: string) => [{ step_id: "s1", claim_id: null, state: "failed", error }, { step_id: "s2", claim_id: "c", state: "executed" }];
const failedProposal = (id: string, error = "boom"): ProposalView =>
  makeProposal({ id, item_id: `item-${id}`, state: "partial", actions: acts, decided_at: NOW - 60_000, results: failedRes(error), evidence: [{ source: "Subject", text: `Mail ${id}` }] });
const softResults = (extra: Record<string, unknown> = {}) => [
  { step_id: "s1", claim_id: null, state: "skipped", error: "Unsubscribe unavailable — archived only", evidence: { unsubscribe: { outcome: "unavailable", kind: "http_400", reason: "HTTP 400 from list-unsubscribe", muted: true, sender: "emails@songkick.com", ...extra } } },
  { step_id: "s2", claim_id: "c", state: "executed" },
];
const softProposal = (id: string, outcome: "unavailable" | "retry_scheduled" = "unavailable"): ProposalView =>
  makeProposal({ id, item_id: `item-${id}`, state: "executed", actions: acts, decided_at: NOW - 60_000, results: softResults({ outcome, next_retry_at: NOW + 3_600_000 }) });

type Answer = (p: Proposal) => { proposal: Proposal; unchanged?: boolean } | Promise<never>;
/** A fake host: `proposals()` answers by state from the store, `respond` by `answer`. */
function host(initial: ProposalView[], answer: Record<string, Answer>) {
  const store = new Map(initial.map(p => [p.id, p as Proposal]));
  const respond = vi.fn(async (id: string) => { const r = await answer[id]!(store.get(id)!); if ("proposal" in r) store.set(id, r.proposal); return r; });
  const proposals = vi.fn(async (o: { state?: string } = {}) => ({ proposals: [...store.values()].filter(p => !o.state || p.state === o.state) }));
  const api = { isAvailable: () => true, proposals, respond, issueAction: vi.fn(), runStatus: vi.fn() } as unknown as ProposalsApi;
  return { api, respond, proposals };
}
function Harness({ api, listed = () => false }: { api: ProposalsApi; listed?: (id: string) => boolean }) {
  const pc = useProposals({ api, pollMs: 10_000 });
  return <FailedActions state={state} controller={pc} isListed={listed} />;
}
const done = (p: Proposal) => ({ proposal: { ...p, state: "executed" as const, results: softResults() } });
const stillFailing = (error: string) => (p: Proposal) => ({ proposal: { ...p, state: "partial" as const, results: failedRes(error) } });

describe("FailedActions: Retry all", () => {
  it("attempts every item, clears the ones that now ran, keeps the still failing one with its reason, and refreshes the host list once", async () => {
    const h = host([failedProposal("a"), failedProposal("b"), failedProposal("c")], { a: async (p: Proposal) => done(p), b: async (p: Proposal) => stillFailing("Page did not confirm")(p), c: async (p: Proposal) => done(p) } as never);
    render(<Harness api={h.api} />);
    await screen.findByText("Failed actions (3)");
    const loadsBefore = h.proposals.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Retry all (3)" }));
    await waitFor(() => expect(screen.getByTestId("failed-actions-banner")).toBeTruthy());
    expect(h.respond).toHaveBeenCalledTimes(3);
    const banner = screen.getByTestId("failed-actions-banner");
    expect(banner.textContent).toBe("Retried 2 of 3, 1 still failing: Mail b. Reason: Archived \u00b7 Unsubscribe failed: Page did not confirm");
    expect(banner.getAttribute("role")).toBe("alert");
    // header counts only the one still failing; the two that ran stay as "Retried: done" for the grace period
    expect(screen.getByText("Failed actions (1)")).toBeTruthy();
    expect(within(screen.getByTestId("failed-action-b")).getByRole("alert").textContent).toContain("Page did not confirm");
    expect(within(screen.getByTestId("failed-action-a")).getByRole("status").textContent).toBe("Retried: done");
    // one refresh of the host's three history states after the loop
    expect(h.proposals.mock.calls.length - loadsBefore).toBeGreaterThanOrEqual(6);
  });

  it("drops the retried-and-done lines after the 5 s grace", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const h = host([failedProposal("a"), failedProposal("b")], { a: async (p: Proposal) => done(p), b: async (p: Proposal) => done(p) } as never);
    render(<Harness api={h.api} />);
    await screen.findByText("Failed actions (2)");
    fireEvent.click(screen.getByRole("button", { name: "Retry all (2)" }));
    await waitFor(() => expect(screen.getByTestId("failed-actions-banner").textContent).toBe("Retried 2 of 2"));
    expect(screen.getByTestId("failed-action-a")).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(screen.queryByTestId("failed-action-a")).toBeNull();
    expect(screen.queryByTestId("failed-actions")).toBeNull();
  });

  it("keeps going when the host refuses one item, and says an unchanged answer was not retried", async () => {
    const h = host([failedProposal("a"), failedProposal("b"), failedProposal("c")], {
      a: async () => { throw new Error("host exploded"); },
      b: async (p: Proposal) => ({ proposal: p, unchanged: true }),
      c: async (p: Proposal) => done(p),
    } as never);
    render(<Harness api={h.api} />);
    await screen.findByText("Failed actions (3)");
    fireEvent.click(screen.getByRole("button", { name: "Retry all (3)" }));
    await waitFor(() => expect(screen.getByTestId("failed-actions-banner")).toBeTruthy());
    expect(h.respond).toHaveBeenCalledTimes(3);
    const text = screen.getByTestId("failed-actions-banner").textContent!;
    expect(text).toContain("Retried 1 of 3");
    expect(text).toContain("1 still failing: Mail a");
    expect(text).toContain("1 not retried, the host returned the earlier result: Mail b");
    expect(within(screen.getByTestId("failed-action-a")).getByRole("alert").textContent).toContain("host exploded");
    expect(within(screen.getByTestId("failed-action-b")).getByRole("alert").textContent).toContain("Not retried, the host returned the earlier result");
  });
});

describe("a skipped/unavailable unsubscribe is not a failure", () => {
  it("is not listed in Failed actions, next to a real failure", async () => {
    const h = host([softProposal("soft"), softProposal("later", "retry_scheduled"), failedProposal("real")], {});
    render(<Harness api={h.api} />);
    await screen.findByText("Failed actions (1)");
    expect(screen.queryByTestId("failed-action-soft")).toBeNull();
    expect(screen.queryByTestId("failed-action-later")).toBeNull();
    expect(screen.getByTestId("failed-action-real")).toBeTruthy();
  });
  it("renders nothing at all when only soft outcomes exist", async () => {
    const h = host([softProposal("soft")], {});
    render(<Harness api={h.api} />);
    await waitFor(() => expect(h.proposals).toHaveBeenCalled());
    expect(screen.queryByTestId("failed-actions")).toBeNull();
  });
  it("yields zero failed actions, zero banner count, zero notifications and no failed activity step", () => {
    const list = [softProposal("soft"), softProposal("later", "retry_scheduled")];
    expect(failedActions({ history: list, byItem: (i, b) => list.find(p => p.item_id === i && p.bucket_id === b) })).toEqual([]);
    expect(todayFailures(list, startOfToday(NOW)).total).toBe(0);
    const facts = proposalFacts(list);
    expect(facts.failedSteps).toEqual([]);
    expect(facts.pending).toEqual([]);
    const input = (f: Partial<typeof facts>) => ({ ready: true, pending: [], failedSteps: [], services: [], bucketNames: { "b-client": "Client requests" }, ...f });
    const before = nextSnapshot(null, input({}));
    expect(deriveScoutNotifications(before, nextSnapshot(before, input(facts)), DEFAULT_NOTIFICATION_SETTINGS)).toEqual([]);
    const rows = buildActivity({ proposals: list, passes: [], buckets: testState.buckets.buckets, items: testState.items.items, sources: testState.items.sources } as never);
    for (const r of rows) { expect(r.errors).toEqual([]); expect(r.steps.some(s => s.state === "failed")).toBe(false); }
  });
});
