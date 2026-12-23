import { describe, expect, it } from "vitest";
import { DEFAULT_NOTIFICATION_SETTINGS } from "../../notifications/notifications";
import { deriveBucketNotifications, deriveScoutNotifications, nextSnapshot, proposalFacts, type ScoutSnapshot, type ScoutSnapshotInput } from "./derive-scout-notifications";
import { makeProposal } from "../fixture-proposals";

const S = DEFAULT_NOTIFICATION_SETTINGS;
const base = (o: Partial<ScoutSnapshotInput> = {}): ScoutSnapshotInput => ({ ready: true, pending: [], failedSteps: [], services: [], bucketNames: { b1: "LC - New Author", b2: "Ads" }, ...o });
const pend = (...ids: string[]) => ids.map(id => ({ id, bucketId: id.startsWith("x") ? "b2" : "b1" }));
/** Feeds snapshots one after another like the hook; returns the notifications of the last step. */
function run(inputs: ScoutSnapshotInput[], settings = S) {
  let prev: ScoutSnapshot | null = null; let out: ReturnType<typeof deriveScoutNotifications> = [];
  for (const i of inputs) { const next = nextSnapshot(prev, i); out = deriveScoutNotifications(prev, next, settings); prev = next; }
  return out;
}

describe("deriveScoutNotifications", () => {
  it("first snapshot is a baseline: nothing notifies, even with pending items", () => {
    expect(run([base({ pending: pend("p1", "p2") })])).toEqual([]);
  });
  it("nothing fires while loading, and the first ready snapshot after loading is a baseline", () => {
    expect(run([base({ ready: false }), base({ ready: false, pending: pend("p1") })])).toEqual([]);
    expect(run([base({ ready: false }), base({ pending: pend("p1") })])).toEqual([]);
    expect(run([base(), base({ ready: false, pending: pend("p9") })])).toEqual([]);
  });
  it("new pending ids give one batched notification naming the buckets", () => {
    const out = run([base(), base({ pending: pend("p1", "p2", "xp3") })]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "scoutApprovalWaiting", target: "to_check", body: "3 emails waiting for approval in LC - New Author, Ads" });
  });
  it("only the new ids count, and the same ids again notify nothing", () => {
    const a = base({ pending: pend("p1") }), b = base({ pending: pend("p1", "p2") });
    expect(run([a, b])[0].body).toBe("1 email waiting for approval in LC - New Author");
    expect(run([a, b, b])).toEqual([]);
    expect(run([base(), base({ pending: pend("p1") }), base(), base({ pending: pend("p1") })])).toEqual([]);
  });
  it("a failed step notifies once, with bucket, step and truncated error", () => {
    const f = { id: "p1:s1", bucketId: "b1", stepId: "s1", stepLabel: "Archive", error: "x".repeat(300) };
    const out = run([base(), base({ failedSteps: [f] })]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "scoutActionFailed", target: "activity" });
    expect(out[0].body.startsWith("LC - New Author · Archive: xxx")).toBe(true);
    expect(out[0].body.length).toBeLessThan(170);
    expect(run([base(), base({ failedSteps: [f] }), base({ failedSteps: [f] })])).toEqual([]);
    expect(run([base({ failedSteps: [f] }), base({ failedSteps: [f] })])).toEqual([]);
  });
  it("a failed sync notifies once with the message", () => {
    const failed = base({ sync: { kind: "failed", at: 5, message: "network down" } });
    expect(run([base(), failed])).toMatchObject([{ kind: "scoutInflowFailed", body: "network down" }]);
    expect(run([base(), failed, failed])).toEqual([]);
  });
  it("a source that failed to sync notifies with label and error, once while it keeps failing", () => {
    const done = (syncedAt: number) => base({ sync: { kind: "done", syncedAt, executed: 0, failedSources: [{ id: "s1", label: "Gmail · LC", error: "401" }] } });
    expect(run([base(), done(1)])).toMatchObject([{ kind: "scoutInflowFailed", body: "Gmail · LC: 401", target: "sources" }]);
    expect(run([base(), done(1), done(2)])).toEqual([]);
  });
  it("a source moving into a bad status notifies once per transition", () => {
    const svc = (bad: boolean) => base({ services: [{ id: "g1", label: "Gmail · LC", bad }] });
    expect(run([svc(false), svc(true)])).toMatchObject([{ kind: "scoutSourceDisconnected", body: "Gmail · LC needs to be reconnected", target: "sources" }]);
    expect(run([svc(false), svc(true), svc(true)])).toEqual([]);
    expect(run([svc(true), svc(true)])).toEqual([]);
    expect(run([svc(false), svc(true), svc(false), svc(true)])).toHaveLength(1);
  });
  it("turned-off toggles suppress their kind", () => {
    const f = { id: "p1:s1", bucketId: "b1", stepId: "s1", stepLabel: "Archive", error: "e" };
    const next = base({ pending: pend("p1"), failedSteps: [f], services: [{ id: "g1", label: "G", bad: true }], sync: { kind: "failed", at: 1, message: "m" } });
    const before = base({ services: [{ id: "g1", label: "G", bad: false }] });
    expect(run([before, next]).length).toBe(4);
    expect(run([before, next], { ...S, scoutApprovalWaiting: false, scoutActionFailed: false, scoutInflowFailed: false, scoutSourceDisconnected: false })).toEqual([]);
  });
  it("automatic handling is off by default and announces the count when on", () => {
    const done = (syncedAt: number, executed: number) => base({ sync: { kind: "done", syncedAt, executed, failedSources: [] } });
    expect(run([base(), done(1, 4)])).toEqual([]);
    const on = { ...S, scoutAutoHandled: true };
    expect(run([base(), done(1, 4)], on)).toMatchObject([{ kind: "scoutAutoHandled", body: "Scout handled 4 emails automatically" }]);
    expect(run([base(), done(1, 1)], on)[0].body).toBe("Scout handled 1 email automatically");
    expect(run([base(), done(1, 4), done(1, 4)], on)).toEqual([]);
    expect(run([base(), done(1, 0)], on)).toEqual([]);
  });
});

describe("proposalFacts", () => {
  it("a running skill step awaiting approval is one extra pending entry that notifies once", () => {
    const p = makeProposal({ id: "a", item_id: "i1", state: "executing", actions: [{ step_id: "k1", kind: "use_skill", tool: null, support: "internal" } as never], results: [{ step_id: "k1", claim_id: null, state: "running", awaiting_approval: true }] });
    const f = proposalFacts([p]);
    expect(f.pending).toEqual([{ id: "a:k1:await", bucketId: p.bucket_id }]);
    const input = (pending: ScoutSnapshotInput["pending"]) => base({ pending: pending.map(x => ({ ...x, bucketId: "b1" })) });
    const out = run([base(), input(f.pending), input(f.pending)]);
    expect(out).toEqual([]);
    const first = run([base(), input(f.pending)]);
    expect(first).toHaveLength(1);
    expect(first[0].kind).toBe("scoutApprovalWaiting");
    expect(first[0].body).toContain("LC - New Author");
  });
  it("splits pending proposals and failed steps (with the step's action label)", () => {
    const pending = makeProposal({ id: "a", item_id: "i1", state: "pending" });
    const failed = makeProposal({ id: "b", item_id: "i2", state: "failed", actions: [{ step_id: "s9", kind: "archive", tool: null, support: "enforced" } as never], results: [{ step_id: "s9", claim_id: null, state: "failed", error: "boom" }] });
    const f = proposalFacts([pending, failed, failed]);
    expect(f.pending.map(p => p.id)).toEqual(["a"]);
    expect(f.failedSteps).toEqual([{ id: "b:s9", bucketId: failed.bucket_id, stepId: "s9", stepLabel: "Archive", error: "boom" }]);
  });
});

describe("deriveBucketNotifications", () => {
  const rec = (n: number) => ({ id: `r${n}`, bucket_id: "b1", bucket_name: "Ads", item_id: `i${n}`, proposal_id: `p${n}`, step_id: "s1", sender: `Sender ${n}`, subject: `Subject ${n}`, at: n });
  it("one record: sender as title, subject as body, opens the item", () => {
    expect(deriveBucketNotifications([rec(1)], S)).toEqual([{ kind: "scoutBucketNotify", title: "Sender 1", body: "Subject 1", key: "bucket-notify:r1", target: { kind: "item", itemId: "i1" } }]);
  });
  it("a burst is one grouped notification with up to three lines and the rest counted", () => {
    const out = deriveBucketNotifications([rec(1), rec(2), rec(3)], S);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ title: "Scout: 3 emails", body: "Sender 1: Subject 1\nSender 2: Subject 2\nSender 3: Subject 3", target: "to_check", key: "bucket-notify:r1,r2,r3" });
    expect(deriveBucketNotifications([1, 2, 3, 4, 5].map(rec), S)[0].body.split("\n")).toHaveLength(4);
    expect(deriveBucketNotifications([1, 2, 3, 4, 5].map(rec), S)[0].body).toMatch(/\nand 2 more$/);
  });
  it("is silent when the kind is off or there is nothing", () => {
    expect(deriveBucketNotifications([rec(1)], { ...S, scoutBucketNotify: false })).toEqual([]);
    expect(deriveBucketNotifications([], S)).toEqual([]);
  });
});

describe("a run parked until the mail is read", () => {
  const act = (kind: string, step_id: string) => ({ step_id, kind, tool: null, support: "enforced" }) as never;
  const parked = (error?: string) => makeProposal({ id: "pk", item_id: "i1", bucket_id: "b1", state: "executing", actions: [act("notify", "s1"), act("archive", "s2")],
    results: [{ step_id: "s1", claim_id: null, state: "executed" }, { step_id: "s2", claim_id: null, state: "running", evidence: { waiting_for: "read" }, ...(error ? { error } : {}) }] });
  const snap = (p: ReturnType<typeof parked>) => base({ ...proposalFacts([p]) });
  const E1 = "Could not check whether this was read: Gmail said 503", E2 = "Could not check whether this was read: token expired";
  it("never counts as waiting for approval", () => {
    expect(proposalFacts([parked()]).pending).toEqual([]);
    expect(run([base(), snap(parked())])).toEqual([]);
  });
  it("notifies once when a lookup error appears, not again while it repeats", () => {
    const out = run([snap(parked()), snap(parked(E1))]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "scoutActionFailed", title: "Couldn't check if this was read", target: "activity" });
    expect(out[0].body).toBe(`LC - New Author · ${E1}`);
    expect(run([snap(parked()), snap(parked(E1)), snap(parked(E1)), snap(parked(E1))])).toEqual([]);
  });
  it("notifies again when the error text changes, and not when it clears", () => {
    const out = run([snap(parked()), snap(parked(E1)), snap(parked(E2))]);
    expect(out).toHaveLength(1);
    expect(out[0].body).toContain("token expired");
    expect(run([snap(parked()), snap(parked(E1)), snap(parked())])).toEqual([]);
  });
  it("follows the action-failed toggle", () => {
    expect(run([snap(parked()), snap(parked(E1))], { ...S, scoutActionFailed: false } as never)).toEqual([]);
  });
});
