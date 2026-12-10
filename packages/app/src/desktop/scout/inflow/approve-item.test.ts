import { afterEach, describe, expect, it, vi } from "vitest";
import { approveRequestId, approveWithoutProposal, bulkFailureText, classifyProposal, watchRunningProposal, type ApproveRunApi } from "./approve-item";
import type { Bucket, Item } from "../types";

const bucket = (steps: Bucket["steps"]): Bucket => ({
  id: "b1", name: "News", code: "NL", workspaceId: null, enabled: true, priority: 1, trigger: "new_message", sourceIds: [],
  conditions: { match: "all", rules: [] }, steps, stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0,
});
const archive: Bucket["steps"] = [{ id: "s1", kind: "archive", label: "Archive" }];
const item = { id: "i1", title: "Digest" } as Item;
const proposal = (state: string, results: unknown[] = []) => ({ id: "p1", state, results }) as never;
const api = (runItem: ApproveRunApi["runItem"]): ApproveRunApi => ({
  state: vi.fn(async () => ({ buckets: [{ bucket_id: "b1", current_revision: "rev-7" }] }) as never),
  runItem: vi.fn(runItem),
});

afterEach(() => vi.restoreAllMocks());

describe("approveWithoutProposal", () => {
  it("runs the bucket's steps with the current revision and a stable request id, ok on executed", async () => {
    const a = api(async () => ({ proposal: proposal("executed") }));
    expect(await approveWithoutProposal({ api: a, bucket: bucket(archive), item })).toEqual({ ok: true });
    expect(a.runItem).toHaveBeenCalledWith({ bucket_id: "b1", revision: "rev-7", item_id: "i1", request_id: "scout-approve-b1-i1", user_approved: true });
    expect(approveRequestId("b1", "i1")).toBe("scout-approve-b1-i1");
  });
  it("partial is a failure carrying the real step reason", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = api(async () => ({ proposal: proposal("partial", [{ step_id: "s1", state: "executed" }, { step_id: "s2", state: "failed", error: "label not found" }]) }));
    expect(await approveWithoutProposal({ api: a, bucket: bucket(archive), item })).toEqual({ ok: false, error: "label not found" });
  });
  it("awaiting_approval after a user approval is a loud failure with the held reason", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = api(async () => ({ awaiting_approval: true, held_reason: "Training: waits for your approval", proposal: proposal("pending") }));
    expect(await approveWithoutProposal({ api: a, bucket: bucket(archive), item })).toEqual({ ok: false, error: "Waiting for your approval (Training: waits for your approval): nothing ran yet." });
    expect(err).toHaveBeenCalledWith("scout.approve_awaiting_after_user_approval", expect.objectContaining({ bucketId: "b1", itemId: "i1" }));
  });
  it("failed keeps the row open: returns the real step error and logs scout.approve_exec_failed", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = api(async () => ({ proposal: proposal("failed", [{ step_id: "s1", state: "failed", error: "Gmail 403: insufficient scope" }]) }));
    expect(await approveWithoutProposal({ api: a, bucket: bucket(archive), item })).toEqual({ ok: false, error: "Gmail 403: insufficient scope" });
    expect(err).toHaveBeenCalledWith("scout.approve_exec_failed", { bucketId: "b1", itemId: "i1", error: "Gmail 403: insufficient scope" });
  });
  it("needs_you, item_error and a thrown error are failures with their text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await approveWithoutProposal({ api: api(async () => ({ needs_you: "reply has no text" })), bucket: bucket(archive), item })).toEqual({ ok: false, error: "Needs you: reply has no text" });
    expect(await approveWithoutProposal({ api: api(async () => ({ item_error: "item gone" })), bucket: bucket(archive), item })).toEqual({ ok: false, error: "item gone" });
    expect(await approveWithoutProposal({ api: api(async () => { throw new Error("host down"); }), bucket: bucket(archive), item })).toEqual({ ok: false, error: "host down" });
  });
  it("a still-running proposal is not success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await approveWithoutProposal({ api: api(async () => ({ proposal: proposal("executing") })), bucket: bucket(archive), item });
    expect(r.ok).toBe(false);
  });
  it("a double click shares one host call", async () => {
    let release!: () => void;
    const a = api(() => new Promise(res => { release = () => res({ proposal: proposal("executed") }); }));
    const p1 = approveWithoutProposal({ api: a, bucket: bucket(archive), item });
    const p2 = approveWithoutProposal({ api: a, bucket: bucket(archive), item });
    await vi.waitFor(() => expect(a.runItem).toHaveBeenCalled());
    release();
    expect(await Promise.all([p1, p2])).toEqual([{ ok: true }, { ok: true }]);
    expect(a.runItem).toHaveBeenCalledTimes(1);
  });
  it("nothing to run (no steps, only note steps, sample data, no api): ok without calling the host", async () => {
    const a = api(async () => ({ proposal: proposal("executed") }));
    expect(await approveWithoutProposal({ api: a, bucket: bucket([]), item })).toEqual({ ok: true });
    expect(await approveWithoutProposal({ api: a, bucket: bucket([{ id: "n", kind: "update_note", label: "Note" }]), item })).toEqual({ ok: true });
    expect(await approveWithoutProposal({ api: a, bucket: bucket(archive), item, sample: true })).toEqual({ ok: true });
    expect(await approveWithoutProposal({ bucket: bucket(archive), item })).toEqual({ ok: true });
    expect(a.runItem).not.toHaveBeenCalled();
  });
});

const skillBucket = (): Bucket => bucket([{ id: "s1", kind: "use_skill", label: "Use a skill", skillName: "summarise" }]);
const runningProposal = (state = "executing") => ({ id: "p9", state, actions: [{ step_id: "s1", kind: "use_skill", args: { skill: "summarise" } }], results: [{ step_id: "s1", state: "running", evidence: { thread: "t1" } }] }) as never;

describe("executing with a running skill step", () => {
  it("is in progress (ok + running), not a failure", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await approveWithoutProposal({ api: api(async () => ({ proposal: runningProposal() })), bucket: skillBucket(), item });
    expect(r).toEqual({ ok: true, running: { skill: "summarise", proposalId: "p9" } });
    expect(err).not.toHaveBeenCalled();
  });
  it("executing WITHOUT a running skill step stays a failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = { id: "p9", state: "executing", actions: [{ step_id: "s1", kind: "archive", args: {} }], results: [{ step_id: "s1", state: "running" }] } as never;
    const r = await approveWithoutProposal({ api: api(async () => ({ proposal: p })), bucket: skillBucket(), item });
    expect(r).toEqual({ ok: false, error: "The bucket's steps did not finish (state: executing)." });
  });
  it("classifyProposal and watchRunningProposal follow it to the final state, bounded", async () => {
    expect(classifyProposal(runningProposal())).toEqual({ kind: "running", skill: "summarise" });
    vi.useFakeTimers();
    try {
      const statuses = [runningProposal(), proposal("executed")];
      const runStatus = vi.fn(async () => ({ proposal: statuses.shift()!, run: null }));
      const settled = vi.fn();
      watchRunningProposal({ runStatus } as never, "p9", settled, [10, 10, 10]);
      await vi.advanceTimersByTimeAsync(30);
      expect(settled).toHaveBeenCalledExactlyOnceWith({ kind: "done" });
      const forever = vi.fn(async () => ({ proposal: runningProposal(), run: null }));
      const timeout = vi.fn();
      watchRunningProposal({ runStatus: forever } as never, "p9", timeout, [10, 10]);
      await vi.advanceTimersByTimeAsync(40);
      expect(forever).toHaveBeenCalledTimes(2);
      expect(timeout).toHaveBeenCalledExactlyOnceWith({ kind: "timeout" });
    } finally { vi.useRealTimers(); }
  });
});

describe("retry and repeated results", () => {
  it("an unchanged failed or partial result is a failure with the stored step error, never success", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = proposal("failed", [{ step_id: "s1", state: "failed", error: "stored: label missing" }]);
    expect(await approveWithoutProposal({ api: api(async () => ({ unchanged: true, proposal: failed })), bucket: bucket(archive), item })).toEqual({ ok: false, error: "stored: label missing" });
    const partial = proposal("partial", [{ step_id: "s1", state: "unsupported", error: "send is not supported" }]);
    expect(await approveWithoutProposal({ api: api(async () => ({ unchanged: true, proposal: partial })), bucket: bucket(archive), item })).toEqual({ ok: false, error: "send is not supported" });
  });
  it("a retry after a failure keeps the stable request id so the host retry path runs (a fresh id would file a second proposal)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const it2 = { id: "i-retry", title: "Retry me" } as Item;
    const a = api(async () => ({ proposal: proposal("failed", [{ step_id: "s1", state: "failed", error: "x" }]) }));
    await approveWithoutProposal({ api: a, bucket: bucket(archive), item: it2 });
    await approveWithoutProposal({ api: a, bucket: bucket(archive), item: it2 });
    const ids = (a.runItem as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0].request_id);
    expect(ids).toEqual(["scout-approve-b1-i-retry", "scout-approve-b1-i-retry"]);
  });
});

describe("retry results", () => {
  it("a retried result is judged by its new state; a stale-revision refusal is shown as the host's text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ok = await approveWithoutProposal({ api: api(async () => ({ retried: true, proposal: proposal("executed") })), bucket: bucket(archive), item });
    expect(ok).toEqual({ ok: true });
    const stale = "Bucket changed since this was proposed, so the old plan is not run again; run the email again to plan it with the current rule";
    expect(await approveWithoutProposal({ api: api(async () => { throw new Error(stale); }), bucket: bucket(archive), item })).toEqual({ ok: false, error: stale });
  });
  it("an unsupported step's error is the failure reason", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await approveWithoutProposal({ api: api(async () => ({ proposal: proposal("partial", [{ step_id: "s1", state: "unsupported", error: "notify has no executor yet: nothing was done" }]) })), bucket: bucket(archive), item });
    expect(r).toEqual({ ok: false, error: "notify has no executor yet: nothing was done" });
  });
});

describe("bulkFailureText", () => {
  it("appends a shared reason once, truncated; different reasons keep (see the rows)", () => {
    expect(bulkFailureText(["A", "B"], ["Feed summary failed: quota", "Feed summary failed: quota"])).toBe("2 failed: A, B. Reason: Feed summary failed: quota");
    expect(bulkFailureText(["A", "B"], ["x", "y"])).toBe("2 failed: A, B (see the rows)");
    expect(bulkFailureText(["A"], ["z".repeat(300)]).length).toBeLessThan(200);
  });
});
