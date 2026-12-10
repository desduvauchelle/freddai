import { beforeEach, describe, expect, it, vi } from "vitest";
import { autoNoteTargets, MAX_AUTO_NOTE_ITEMS, resetAutoNotePassesForTests, runAutoNotePasses } from "./auto-note-pass";
import { resetRunGuardForTests, tryLockBucket } from "./run-bucket";
import type { Bucket, BucketStep, Item } from "../types";
import type { NotePass } from "../auto-api";

const noteStep = { id: "n1", kind: "update_note", label: "Keep a note updated", detail: "d" } as BucketStep;
const mkBucket = (o: Partial<Bucket> = {}): Bucket => ({ id: "b1", name: "Newsletters", code: "NL", workspaceId: null, enabled: true, priority: 1, trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [] }, steps: [noteStep], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, ...o });
const mkItem = (id: string, o: Partial<Item> = {}): Item => ({ id, type: "email", title: `Mail ${id}`, receivedAt: 1000 + Number(id.replace(/\D/g, "") || 0), status: "new", ownerBucketId: "b1", sourceId: "s1", from: { name: "A", email: "a@x.com" }, preview: "p", data: { kind: "email", account: "me@x.com", thread: [{ id: "m", from: {}, at: 1, body: "body" }] }, ...o } as unknown as Item);
const mkPass = (itemIds: string[] | undefined, o: Partial<NotePass> = {}): NotePass => ({ thread: "t", bucket_id: "b1", step_id: "n1", note_id: "x", title: "Newsletters", summary: "s", changed: true, restore_at: 0, at: 1, item_ids: itemIds, ...o });

/** Fake host: logged passes per bucket, a pass is "written" by runNotePass's poll via notePasses({thread}). */
function fakeApi(opts: { passes?: NotePass[]; mode?: string; paused?: boolean; fail?: boolean; changed?: boolean; awaiting?: boolean; failWith?: string } = {}) {
  const logged: NotePass[] = [...(opts.passes ?? [])];
  const runNotePass = vi.fn(async (a: { prompt: string }) => {
    if (opts.fail) throw new Error(opts.failWith ?? "agent exploded");
    const ids = [...a.prompt.matchAll(/\(item id ([^)]+)\)/g)].map(m => m[1]!);
    logged.unshift(mkPass(ids, { thread: "tnew", changed: opts.awaiting ? false : opts.changed ?? true, ...(opts.awaiting ? { awaiting_approval: true, proposal_id: "p1", held_reason: "Training: waits for your approval" } : {}) }));
    return { thread: "tnew", run_id: "r" };
  });
  const notePasses = vi.fn(async (a: { bucket_id?: string; thread?: string } = {}) => ({ passes: logged.filter(p => (!a.bucket_id || p.bucket_id === a.bucket_id) && (!a.thread || p.thread === a.thread)), thread_finished: true }));
  const state = vi.fn(async () => ({ buckets: [{ bucket_id: "b1", mode: opts.mode ?? "automatic", paused: opts.paused ?? false }] }));
  const listNotes = vi.fn(async () => ({ notes: [] }));
  return { api: { state, runNotePass, notePasses, listNotes } as never, runNotePass, notePasses, state };
}
const quiet = { info: vi.fn(), error: vi.fn() };
const run = (api: never, buckets: Bucket[], items: Item[]) => runAutoNotePasses({ api, buckets, items, accountFor: () => "me@x.com", log: quiet, pollMs: 1 });

beforeEach(() => { resetAutoNotePassesForTests(); resetRunGuardForTests(); quiet.info.mockClear(); quiet.error.mockClear(); });

describe("runAutoNotePasses", () => {
  it("never calls the host for a bucket without an update_note step", async () => {
    const f = fakeApi();
    const r = await run(f.api, [mkBucket({ steps: [{ id: "a", kind: "archive", label: "A" } as BucketStep] }), mkBucket({ id: "b2", steps: [{ ...noteStep, enabled: false }] })], [mkItem("i1"), mkItem("i2", { ownerBucketId: "b2" })]);
    expect(r).toEqual([]);
    expect(f.state).not.toHaveBeenCalled(); expect(f.notePasses).not.toHaveBeenCalled(); expect(f.runNotePass).not.toHaveBeenCalled();
  });
  it("updates the note from new emails, then does not re-send covered ones (changed or unchanged); a new item sends only the uncovered", async () => {
    const f = fakeApi({ changed: false });
    const items = [mkItem("i1"), mkItem("i2")];
    const r1 = await run(f.api, [mkBucket()], items);
    expect(r1).toMatchObject([{ bucketId: "b1", stepId: "n1", changed: false, warnings: [] }]);
    expect(f.runNotePass).toHaveBeenCalledTimes(1);
    expect(await run(f.api, [mkBucket()], items)).toEqual([]);
    expect(f.runNotePass).toHaveBeenCalledTimes(1);
    await run(f.api, [mkBucket()], [...items, mkItem("i3")]);
    expect(f.runNotePass).toHaveBeenCalledTimes(2);
    const prompt = (f.runNotePass.mock.calls[1]![0] as { prompt: string }).prompt;
    expect(prompt).toContain("item id i3"); expect(prompt).not.toContain("item id i1");
  });
  it("skips items covered by a pass already in the host log (previous session) and includes handled/archived ones", () => {
    const items = [mkItem("i1"), mkItem("i2", { status: "handled" }), mkItem("i3", { status: "done" }), mkItem("i4", { ownerBucketId: "other" }), mkItem("i5", { type: "slack" } as never)];
    const { targets } = autoNoteTargets(mkBucket(), noteStep, items, [mkPass(["i1"]), mkPass(["i9"], { bucket_id: "other" }), mkPass(["i2"], { step_id: "n2" })]);
    expect(targets.map(t => t.id).sort()).toEqual(["i2", "i3"]);
  });
  it("ignores suggested, disabled and not-activated buckets", async () => {
    const f = fakeApi();
    expect(await run(f.api, [mkBucket({ suggested: true }), mkBucket({ enabled: false })], [mkItem("i1")])).toEqual([]);
    expect(f.state).not.toHaveBeenCalled();
    for (const o of [{ mode: "draft" }, { paused: true }]) {
      const g = fakeApi(o);
      expect(await run(g.api, [mkBucket()], [mkItem("i1")])).toEqual([]);
      expect(g.runNotePass).not.toHaveBeenCalled();
    }
  });
  it("caps one pass at the 25 most recent emails and logs scout-auto-note.capped", async () => {
    const f = fakeApi();
    const items = Array.from({ length: 30 }, (_, n) => mkItem(`i${n + 1}`));
    await run(f.api, [mkBucket()], items);
    const prompt = (f.runNotePass.mock.calls[0]![0] as { prompt: string }).prompt;
    expect([...prompt.matchAll(/\(item id /g)]).toHaveLength(MAX_AUTO_NOTE_ITEMS);
    expect(prompt).toContain("item id i30"); expect(prompt).not.toContain("item id i5)");
    expect(quiet.info).toHaveBeenCalledWith("scout-auto-note.capped", expect.objectContaining({ pending: 30, sent: 25 }));
  });
  it("skips a bucket a manual run holds, logs it, and picks it up once free", async () => {
    const f = fakeApi();
    expect(tryLockBucket("b1")).toBe(true);
    expect(await run(f.api, [mkBucket()], [mkItem("i1")])).toEqual([]);
    expect(f.runNotePass).not.toHaveBeenCalled();
    expect(quiet.info).toHaveBeenCalledWith("scout-auto-note.skipped_busy", { bucketId: "b1", stepId: "n1" });
    resetRunGuardForTests();
    expect(await run(f.api, [mkBucket()], [mkItem("i1")])).toHaveLength(1);
  });
  it("reports a failure loudly, does not retry the same items, and retries when a new email arrives", async () => {
    const f = fakeApi({ fail: true });
    const items = [mkItem("i1")];
    const r = await run(f.api, [mkBucket()], items);
    expect(r).toMatchObject([{ bucketId: "b1", stepId: "n1", changed: false, error: "agent exploded" }]);
    expect(quiet.error).toHaveBeenCalledWith("scout-auto-note.failed", { bucketId: "b1", stepId: "n1", itemIds: ["i1"], message: "agent exploded" });
    expect(await run(f.api, [mkBucket()], items)).toEqual([]);
    expect(f.runNotePass).toHaveBeenCalledTimes(1);
    expect(await run(f.api, [mkBucket()], [...items, mkItem("i2")])).toHaveLength(1);
    expect(f.runNotePass).toHaveBeenCalledTimes(2);
    expect((f.runNotePass.mock.calls[1]![0] as { prompt: string }).prompt).toContain("item id i1");
  });
  it("two note steps on one bucket run two passes", async () => {
    const f = fakeApi();
    const r = await run(f.api, [mkBucket({ steps: [noteStep, { ...noteStep, id: "n2", noteTitle: "Second" }] })], [mkItem("i1")]);
    expect(f.runNotePass).toHaveBeenCalledTimes(2);
    expect(r.map(x => x.stepId)).toEqual(["n1", "n2"]);
  });
  it("Baby monitor: an awaiting_approval pass is a normal outcome (not changed, no error), is logged as such, and the covered emails are not sent again", async () => {
    const f = fakeApi({ awaiting: true, mode: "training" });
    const items = [mkItem("i1"), mkItem("i2")];
    const r = await run(f.api, [mkBucket()], items);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ bucketId: "b1", changed: false, awaitingApproval: true, proposalId: "p1" });
    expect(r[0]!.error).toBeUndefined();
    expect(quiet.info).toHaveBeenCalledWith("scout-auto-note.awaiting_approval", expect.objectContaining({ proposalId: "p1", changed: false }));
    expect(quiet.error).not.toHaveBeenCalled();
    // The next sync (same emails, proposal still pending) does not run another pass.
    expect(await run(f.api, [mkBucket()], items)).toEqual([]);
    expect(f.runNotePass).toHaveBeenCalledTimes(1);
  });
  it("a pass refused because the bucket was paused after the state read is skipped quietly; any other error is returned and logged", async () => {
    const paused = fakeApi({ fail: true, failWith: "Bucket b1 is paused" });
    expect(await run(paused.api, [mkBucket()], [mkItem("i1")])).toEqual([]);
    expect(quiet.info).toHaveBeenCalledWith("scout-auto-note.skipped_paused", expect.anything());
    const bad = fakeApi({ fail: true, failWith: "HTTP 500 from host" });
    const r = await run(bad.api, [mkBucket()], [mkItem("i1")]);
    expect(r).toMatchObject([{ error: "HTTP 500 from host", changed: false }]);
    expect(quiet.error).toHaveBeenCalledWith("scout-auto-note.failed", expect.objectContaining({ message: "HTTP 500 from host" }));
  });
});
