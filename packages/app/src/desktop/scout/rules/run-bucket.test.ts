import { describe, expect, it, vi } from "vitest";
import { explainRunScope, runBucketOnItems } from "./run-bucket";
import { isUntouchedBucket } from "../model";
import { newStep, STEP_DEFS } from "../buckets/editor-model";
import { SUPPORTED_STEPS } from "../buckets/auto-model";
import { ACTION_LABEL } from "../proposals/proposals-model";
import { parseBucketsFile } from "../store";
import type { Bucket, Item } from "../types";
import type { ScoutAutoApi } from "../auto-api";

const bucket0 = (): Bucket => ({ id: "b1", name: "B", code: "B", workspaceId: null, enabled: true, priority: 1, trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [] }, steps: [{ id: "s", kind: "label", label: "Label it" }], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, suggested: false });
const snap = { messageId: "m1", threadId: "t", account: "a@x.com", from: "A", subject: "S", snippet: "", date: 1, addedAt: 2 };

describe("archived examples are never acted on", () => {
  it("Run now only walks positive inbox ids, never archived snapshots", () => {
    const scope = explainRunScope({ ...bucket0(), examples: { positive: [], negative: [], archived: [snap] } }, []);
    expect(scope.targets).toEqual([]);
    expect(scope.skipped).toEqual([]);
    expect(scope.stepsNote).toBe("This bucket has no positive example emails to run on.");
  });
  it("a bucket with only archived examples is not untouched, so triage can still describe it", () => {
    expect(isUntouchedBucket(bucket0())).toBe(true);
    expect(isUntouchedBucket({ ...bucket0(), examples: { positive: [], negative: [], archived: [snap] } })).toBe(false);
  });
  it("a persisted buckets file without `archived` loads unchanged, and one with it keeps it", () => {
    const file = (examples: unknown) => JSON.stringify({ version: 2, buckets: [{ ...bucket0(), examples }], rulesLearned: [] });
    expect(parseBucketsFile(file({ positive: ["a"], negative: [] })).buckets[0]!.examples).toEqual({ positive: ["a"], negative: [] });
    expect(parseBucketsFile(file({ positive: [], negative: [], archived: [snap] })).buckets[0]!.examples!.archived).toEqual([snap]);
  });
});

describe("note-only buckets run on every open email filed in them", () => {
  const noteBucket = (): Bucket => ({ ...bucket0(), steps: [{ id: "n", kind: "update_note", label: "Note" }], examples: { positive: ["i1"], negative: [] } });
  const it_ = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: id, status: "new", ownerBucketId: "b1", ...extra }) as never;
  it("adds owned, not-done items to the examples; skips other buckets and done items", () => {
    const scope = explainRunScope(noteBucket(), [it_("i1"), it_("i2"), it_("i3", { status: "handled" }), it_("i4", { ownerBucketId: "other" })]);
    expect(scope.targets.map(t => t.id)).toEqual(["i1", "i2"]);
  });
  it("a bucket with a mail step stays on its examples", () => {
    const b = { ...noteBucket(), steps: [{ id: "n", kind: "update_note", label: "Note" }, { id: "a", kind: "archive", label: "Archive" }] } as Bucket;
    expect(explainRunScope(b, [it_("i1"), it_("i2")]).targets.map(t => t.id)).toEqual(["i1"]);
  });
});

describe("use_skill steps", () => {
  const skillBucket = (): Bucket => ({ ...bucket0(), steps: [{ id: "k", kind: "use_skill", label: "Use tone", skillName: "tone" }], examples: { positive: ["i1"], negative: [] } });
  const mail = { id: "i1", title: "Hello", status: "new", ownerBucketId: "b1", from: { name: "Ann", email: "a@x.com" } } as never;
  const proposal = (state: string, extra: Record<string, unknown> = {}) => ({ id: "p1", actions: [{ step_id: "k", kind: "use_skill", args: { skill: "tone" } }], results: [{ step_id: "k", claim_id: null, state, evidence: { thread: "t-9" }, ...extra }] }) as never;
  const mkApi = (first: unknown, statuses: unknown[]) => ({
    state: vi.fn(async () => ({ buckets: [{ bucket_id: "b1", current_revision: "r1" }] })),
    runItem: vi.fn(async () => ({ proposal: first })),
    runStatus: vi.fn(async () => ({ proposal: statuses.length > 1 ? statuses.shift() : statuses[0], run: null })),
  }) as never;

  it("a use_skill-only bucket is runnable on its examples", () => {
    const scope = explainRunScope(skillBucket(), [mail]);
    expect(scope.targets.map(t => t.id)).toEqual(["i1"]);
    expect(scope.stepsNote).toBeUndefined();
  });
  it("renders a running skill, polls runStatus until terminal, then shows done", async () => {
    const api = mkApi(proposal("running"), [proposal("running"), proposal("executed")]);
    const seen: string[][] = [];
    const r = await runBucketOnItems({ api, bucket: skillBucket(), targets: [mail], accounts: ["a@x.com"], pollMs: 1, onRows: rows => seen.push(rows.flatMap(x => x.lines)) });
    expect((api as never as { runStatus: { mock: { calls: unknown[] } } }).runStatus.mock.calls).toHaveLength(2);
    expect(r.started && r.rows[0]!.lines).toEqual(["✓ tone skill done"]);
  });
  it("shows 'running' text when the poll gives up, and the error when it fails", async () => {
    const running = await runBucketOnItems({ api: mkApi(proposal("running"), [proposal("running"), proposal("running"), proposal("running")]), bucket: skillBucket(), targets: [mail], accounts: [], pollMs: 1, skillTimeoutMs: 5 });
    expect(running.started && running.rows[0]!.lines).toEqual(["tone skill running"]);
    const failed = await runBucketOnItems({ api: mkApi(proposal("failed", { error: "boom" }), []), bucket: skillBucket(), targets: [mail], accounts: [] });
    expect(failed.started && failed.rows[0]).toMatchObject({ kind: "error", lines: ["✗ tone skill: boom"] });
  });
});

describe("runBucketOnItems concurrency", () => {
  it("refuses a second run of the same bucket while one is in flight", async () => {
    let release: (v: unknown) => void = () => {};
    const gate = new Promise(r => { release = r; });
    const bucket = { id: "b1", name: "B", steps: [{ id: "s1", kind: "archive", label: "Archive" }], sourceIds: [] } as unknown as Bucket;
    const item = { id: "i1", sourceId: "s", title: "T", status: "new", from: { name: "A" } } as unknown as Item;
    const api = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b1", current_revision: "r" }] })), runItem: vi.fn(async () => { await gate; return { item_error: "x" }; }) } as unknown as ScoutAutoApi;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = runBucketOnItems({ api, bucket, targets: [item], accounts: [] });
    const second = await runBucketOnItems({ api, bucket, targets: [item], accounts: [] });
    expect(second).toMatchObject({ started: false });
    release(null);
    expect((await first).started).toBe(true);
    expect(api.runItem).toHaveBeenCalledTimes(1);
    // Free again afterwards.
    expect((await runBucketOnItems({ api, bucket, targets: [item], accounts: [] })).started).toBe(true);
  });
});

describe("explainRunScope skip codes", () => {
  it("classifies by code: gone for examples missing from the inbox, handled for settled ones", () => {
    const b = { ...bucket0(), examples: { positive: ["missing", "i1"], negative: [] } };
    const scope = explainRunScope(b, [{ id: "i1", title: "i1", status: "handled", ownerBucketId: "b1" } as never]);
    expect(scope.skipped.map(s => [s.itemId, s.code])).toEqual([["missing", "gone"], ["i1", "handled"]]);
  });
});

describe("Delete step", () => {
  it("is offered like Archive (Gmail pill), is supported, and moves mail to Trash only", () => {
    const d = STEP_DEFS.find(x => x.kind === "delete")!;
    expect(d.label).toBe("Delete");
    expect(d.tool).toBe("Gmail");
    expect(d.detail).toMatch(/Trash/);
    expect(newStep("delete")).toMatchObject({ kind: "delete", label: "Delete", tool: "Gmail" });
    expect(SUPPORTED_STEPS.has("delete")).toBe(true);
    expect(ACTION_LABEL.delete).toBe("Delete");
  });
});
