// @vitest-environment jsdom
/** The host's final "Only after marked as read" rules as the UI shows them: a deferral that ended unrun, the Run refusal, host-level sync errors, the RunLog layout. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Item, Bucket } from "../types";
import type { Proposal, ScoutAutoApi, StepResult } from "../auto-api";
import { makeProposal, sendAction } from "../fixture-proposals";
import { buildActivity } from "../activity/activity-model";
import { makeTestState } from "../overview/test-state";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../notifications/notifications";
import { deriveScoutNotifications, nextSnapshot, proposalFacts, type ScoutSnapshot, type ScoutSnapshotInput } from "../notify/derive-scout-notifications";
import { awaitsOwner, orphanProposals, stateLabel } from "../proposals/proposals-model";
import { endedWithoutRunning, notRunReason } from "./run-log-model";
import { ProposalCall, ProposalOutcome, ProposalButtons } from "../proposals/ProposalParts";
import type { ProposalsController } from "../proposals/useProposals";
import { InflowSyncChip } from "../inflow/InflowCheckingChip";
import { normalizeSyncResult, type SyncResult } from "../inflow/sync";
import { runBucketOnItems } from "./run-bucket";
import { RunLog } from "./RunLog";

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const WHY = "the email no longer exists at the provider";
const act = (kind: string, step_id: string) => ({ ...sendAction(step_id, "a", "b"), kind });
const ended = (over: Partial<Proposal> = {}) => makeProposal({
  id: "gone", item_id: "i1", bucket_id: "b1", state: "stale", held_reason: WHY, actions: [act("notify", "s1"), act("feed", "s2"), act("archive", "s3")],
  results: [
    { step_id: "s1", claim_id: null, state: "executed" },
    { step_id: "s2", claim_id: null, state: "skipped", error: `Not run: ${WHY}` },
    { step_id: "s3", claim_id: null, state: "skipped", error: `Not run: ${WHY}` },
  ], ...over });
/** A stale proposal after a bucket edit: never ran, needs the owner's re-approval. */
const editedStale = () => makeProposal({ id: "edited", item_id: "i2", bucket_id: "b1", state: "stale", held_reason: "Bucket changed since this was proposed", actions: [act("archive", "s1")] });
const ctl = { card: () => ({ busy: false, stale: false, polling: false }), approve: vi.fn(), ignore: vi.fn(), notNow: vi.fn() } as unknown as ProposalsController;

describe("fact 1: a deferral that ended without running", () => {
  it("is recognised by its skipped Not run results, and a normal stale proposal is not", () => {
    expect(endedWithoutRunning(ended())).toBe(true);
    expect(notRunReason(ended())).toBe(`Not run: ${WHY}`);
    expect(endedWithoutRunning(editedStale())).toBe(false);
    expect(notRunReason(editedStale())).toBeUndefined();
    expect(endedWithoutRunning(ended({ state: "executed" }))).toBe(false);
  });
  it("needs nobody: not awaiting the owner, not a notification, not an orphan, labelled Not run", () => {
    expect(awaitsOwner(ended())).toBe(false);
    expect(awaitsOwner(editedStale())).toBe(true);
    expect(stateLabel(ended())).toBe("Not run");
    expect(stateLabel(editedStale())).toBe("Out of date");
    expect(proposalFacts([ended(), editedStale()]).pending).toEqual([]);
    const inbox = new Set(["i1", "i2"]);
    expect(orphanProposals([ended(), editedStale()], inbox, new Set()).map(p => p.id)).toEqual(["edited"]);
  });
  it("never fires scout_approval_waiting, even when it appears after the baseline", () => {
    const input = (ps: Proposal[]): ScoutSnapshotInput => ({ ready: true, services: [], bucketNames: { b1: "B" }, ...proposalFacts(ps) });
    let prev: ScoutSnapshot | null = null; let out: unknown[] = [];
    for (const i of [input([]), input([ended()])]) { const next = nextSnapshot(prev, i); out = deriveScoutNotifications(prev, next, DEFAULT_NOTIFICATION_SETTINGS); prev = next; }
    expect(out).toEqual([]);
  });
  it("Activity reads as Not run with the host's reason, skipped steps, not waiting and no error", () => {
    const s = makeTestState();
    const [row] = buildActivity({ buckets: s.buckets.buckets, items: s.items.items, sources: s.items.sources, proposals: [ended()], passes: [] });
    expect(row!.how).toBe(`Not run: ${WHY}`);
    expect(row!.waiting).toBe(false);
    expect(row!.steps.map(x => x.state)).toEqual(["done", "skipped", "skipped"]);
    expect(row!.errors).toEqual([]);
  });
  it("the proposal card shows the reason and no re-approval banner or Approve button", () => {
    render(<><ProposalCall proposal={ended()} card={{ busy: false, stale: false, polling: false }} /><ProposalButtons proposal={ended()} controller={ctl} /></>);
    expect(screen.getByTestId("not-run-reason").textContent).toBe(`Not run: ${WHY}`);
    expect(screen.queryByText(/Out of date/)).toBeNull();
    expect(document.querySelector(".prp-stale")).toBeNull();
    expect((screen.getByRole("button", { name: "Not run" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /Approve|Archive/ })).toBeNull();
  });
  it("the inflow outcome says Not run with the reason", () => {
    render(<ProposalOutcome proposal={ended()} controller={ctl} />);
    expect(screen.getByRole("status").textContent).toBe(`Not run: ${WHY}`);
  });
  it("RunLog marks the row Not run and states the reason once, under the steps", async () => {
    const api = { proposals: vi.fn(async () => ({ proposals: [ended()] })), notePasses: vi.fn(async () => ({ passes: [] })) } as unknown as ScoutAutoApi;
    render(<RunLog bucketId="b1" items={[{ id: "i1", title: "Digest", from: { name: "Alpha" } }] as unknown as Item[]} api={api} />);
    const row = await screen.findByTestId("log-row-gone");
    expect(row.textContent).toContain("Not run");
    expect(row.textContent).not.toContain("Waiting for your OK");
    const lines = [...row.querySelectorAll(".rl-log-steps span")].map(s => s.textContent);
    expect(lines).toEqual(["✓ Notified you", "— feed not run", "— archive not run", `Not run: ${WHY}`]);
  });
});

describe("fact 2: a manual Run refused while waiting", () => {
  const bucket = { id: "b1", name: "Newsletters", steps: [{ id: "a", kind: "archive", label: "Archive", enabled: true }] } as unknown as Bucket;
  const mail = { id: "i1", title: "Hello", status: "new", ownerBucketId: "b1", from: { name: "Ann", email: "a@x.com" } } as unknown as Item;
  const REFUSAL = "Newsletters already ran on this email and is waiting until it is marked as read (proposal p-9); nothing was run again";
  it("shows the host's refusal verbatim on the email's row", async () => {
    const api = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b1", current_revision: "r1" }] })), runItem: vi.fn(async () => { throw new Error(REFUSAL); }) } as unknown as ScoutAutoApi;
    const r = await runBucketOnItems({ api, bucket, targets: [mail], accounts: [] });
    if (!r.started) throw new Error(r.error);
    expect(r.rows[0]).toMatchObject({ kind: "error", lines: [`✗ ${REFUSAL}`] });
  });
  it("a returned proposal still parked for read is shown as waiting, not polled for 30 minutes and not an approval", async () => {
    const parked = { id: "p-9", state: "executing", actions: [{ step_id: "a", kind: "archive", args: null }], results: [{ step_id: "a", claim_id: null, state: "running", evidence: { waiting_for: "read" } }] } as unknown as Proposal;
    const api = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b1", current_revision: "r1" }] })), runItem: vi.fn(async () => ({ proposal: parked, existing: true, waiting_for_read: true })), runStatus: vi.fn() } as unknown as ScoutAutoApi;
    const r = await runBucketOnItems({ api, bucket, targets: [mail], accounts: [], pollMs: 1, skillTimeoutMs: 50 });
    if (!r.started) throw new Error(r.error);
    expect(api.runStatus).not.toHaveBeenCalled();
    expect(r.rows[0]).toMatchObject({ kind: "ok", lines: ["… archive: Waits until read"] });
    expect(r.rows[0]!.awaiting).toBeUndefined();
  });
});

describe("fact 3: host-level sync errors", () => {
  const TEXT = "Checking emails that wait to be read: scout-automation/after-read.json: permission denied";
  const result = (errors: unknown[]): SyncResult => normalizeSyncResult({ syncedAt: 1, sources: [{ sourceId: "s1", fetched: 1, newItems: 0 }], matched: 0, proposed: 0, executed: 0, needsAgent: 0, errors } as unknown as SyncResult);
  it("an {error} entry with no sourceId becomes visible text", () => {
    expect(result([{ error: TEXT }]).errors).toEqual([TEXT]);
  });
  it("the Inflow chip turns red and shows it, instead of 'Synced'", () => {
    render(<InflowSyncChip sync={{ phase: "done", result: result([{ error: TEXT }]) }} labelOf={id => id} onRetry={() => {}} />);
    expect(screen.getByTestId("inflow-sync-error").textContent).toContain(TEXT);
    expect(screen.queryByTestId("inflow-checked")).toBeNull();
  });
  it("a clean sync still reads Synced", () => {
    render(<InflowSyncChip sync={{ phase: "done", result: result([]) }} labelOf={id => id} onRetry={() => {}} />);
    expect(screen.getByTestId("inflow-checked")).toBeTruthy();
  });
  it("notifies once per new error text (scoutInflowFailed), not on every repeat", () => {
    const done = (syncedAt: number, hostErrors: string[]): ScoutSnapshotInput => ({ ready: true, pending: [], failedSteps: [], services: [], bucketNames: {}, sync: { kind: "done", syncedAt, executed: 0, failedSources: [], hostErrors } });
    const step = (inputs: ScoutSnapshotInput[]) => { let prev: ScoutSnapshot | null = null; let out: ReturnType<typeof deriveScoutNotifications> = []; for (const i of inputs) { const n = nextSnapshot(prev, i); out = deriveScoutNotifications(prev, n, DEFAULT_NOTIFICATION_SETTINGS); prev = n; } return out; };
    const first = step([done(1, []), done(2, [TEXT])]);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: "scoutInflowFailed", target: "activity" });
    expect(first[0]!.body).toContain(TEXT);
    expect(step([done(1, []), done(2, [TEXT]), done(3, [TEXT])])).toEqual([]);
  });
});

describe("fact 4: RunLog read-check error layout", () => {
  it("lists every step line first and the error on its own line beneath them", async () => {
    const E = "Could not check whether this was read: Gmail said 503";
    const p = makeProposal({ id: "pk", item_id: "i1", bucket_id: "b1", state: "executing", actions: [act("notify", "s1"), act("feed", "s2"), act("archive", "s3")],
      results: [
        { step_id: "s1", claim_id: null, state: "executed" } as StepResult,
        { step_id: "s2", claim_id: null, state: "running", evidence: { waiting_for: "read" }, error: E },
        { step_id: "s3", claim_id: null, state: "running", evidence: { waiting_for: "read" }, error: E },
      ] });
    const api = { proposals: vi.fn(async () => ({ proposals: [p] })), notePasses: vi.fn(async () => ({ passes: [] })) } as unknown as ScoutAutoApi;
    render(<RunLog bucketId="b1" items={[]} api={api} />);
    const row = await screen.findByTestId("log-row-pk");
    await waitFor(() => expect(row.querySelectorAll(".rl-log-steps span").length).toBeGreaterThan(0));
    expect([...row.querySelectorAll(".rl-log-steps span")].map(s => s.textContent)).toEqual(["✓ Notified you", "… feed: Waits until read", "… archive: Waits until read", `✗ ${E}`]);
  });
});
