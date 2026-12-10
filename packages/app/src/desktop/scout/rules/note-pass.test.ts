import { describe, expect, it, vi } from "vitest";
import { buildNotePassPrompt, runNotePass, itemBody } from "./note-pass";
import type { Bucket, BucketStep, Item } from "../types";

const bucket = { id: "ci", name: "CI failures" } as Bucket;
const step = { id: "n1", kind: "update_note", label: "Keep a note updated", detail: "one line per failure; keep one week" } as BucketStep;
const item = (id: string): Item => ({ id, title: `Build failed ${id}`, receivedAt: Date.UTC(2026, 10, 18), from: { name: "CI", email: "ci@x.com" }, preview: "preview", externalThreadId: "abc", externalId: "m1", data: { kind: "email", account: "me@x.com", thread: [] } } as unknown as Item);

describe("buildNotePassPrompt", () => {
  it("carries the instructions, current note, every email and the single-call rule", () => {
    const p = buildNotePassPrompt({ bucket, step, currentMarkdown: "- old", now: Date.UTC(2026, 10, 19), items: [{ id: "i1", sender: "CI", subject: "S1", date: "2026-11-18", body: "boom 1" }, { id: "i2", sender: "CI", subject: "S2", date: "2026-11-18", body: "boom 2" }] });
    expect(p).toContain("one line per failure; keep one week");
    expect(p).toContain("- old");
    expect(p).toContain("boom 1");
    expect(p).toContain("boom 2");
    expect(p).toContain("batch of 2 emails");
    expect(p).toContain("freddai_scout_write_note");
    expect(p).toContain('item_ids: ["i1", "i2"]');
    expect(p).toContain("2026-11-19");
    expect(buildNotePassPrompt({ bucket, step, currentMarkdown: "", now: 0, items: [] })).toContain("(empty)");
  });
});

describe("itemBody", () => {
  it("prefers the thread on the item, then the fetched thread, then the preview, and reports a failed fetch", async () => {
    const w: string[] = [];
    const withBody = { ...item("i1"), data: { kind: "email", account: "a", thread: [{ id: "m", from: {}, at: 1, body: "inline text" }] } } as unknown as Item;
    expect(await itemBody(withBody, "me@x.com", w)).toBe("inline text");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await itemBody(item("i2"), "me@x.com", w)).toBe("preview");
    expect(w[0]).toContain("Could not read the full text");
  });
});

describe("runNotePass", () => {
  const pass = { thread: "t1", bucket_id: "ci", step_id: "n1", note_id: "x", title: "CI failures", summary: "s", changed: true, restore_at: 0, at: 1 };
  const mk = (passes: ReturnType<typeof vi.fn>) => ({ listNotes: vi.fn(async () => ({ notes: [] })), runNotePass: vi.fn(async () => ({ thread: "t1", run_id: "r" })), notePasses: passes }) as never;
  const base = { bucket, step, items: [item("i1")], clickId: "c", pollMs: 1, loadBody: async () => "body" };
  it("polls until the pass is logged", async () => {
    const passes = vi.fn().mockResolvedValueOnce({ passes: [], thread_finished: false }).mockResolvedValue({ passes: [pass], thread_finished: false });
    const r = await runNotePass({ ...base, api: mk(passes) });
    expect(r.pass.title).toBe("CI failures");
    expect(passes).toHaveBeenCalledTimes(2);
  });
  it("never sends the mail account as the launch account", async () => {
    const passes = vi.fn(async () => ({ passes: [pass], thread_finished: false }));
    const api = mk(passes as never) as unknown as { runNotePass: ReturnType<typeof vi.fn> };
    await runNotePass({ ...base, account: "me@x.com", api: api as never });
    const arg = api.runNotePass.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg).not.toHaveProperty("account");
    expect(arg.bucket_id).toBe("ci");
  });
  it("puts the host's current note markdown (camelCase listNotes rows) into the launched prompt", async () => {
    const passes = vi.fn(async () => ({ passes: [pass], thread_finished: false }));
    const api = mk(passes as never) as unknown as { listNotes: ReturnType<typeof vi.fn>; runNotePass: ReturnType<typeof vi.fn> };
    api.listNotes.mockResolvedValue({ notes: [{ id: "note-ci-n1", bucketId: "ci", stepId: "n1", markdown: "- 2026-11-12 · old entry to keep" }] });
    await runNotePass({ ...base, api: api as never });
    const prompt = (api.runNotePass.mock.calls[0]![0] as { prompt: string }).prompt;
    expect(prompt).toContain("CURRENT NOTE:\n- 2026-11-12 · old entry to keep\nEND CURRENT NOTE");
    expect(prompt).toContain("START FROM the CURRENT NOTE");
  });
  it("Baby monitor: a pending update proposal's text is the base of the next pass (so its facts are not dropped), and the awaiting pass is returned as logged", async () => {
    const awaiting = { ...pass, changed: false, awaiting_approval: true, proposal_id: "pn1" };
    const passes = vi.fn(async () => ({ passes: [awaiting], thread_finished: false }));
    const api = mk(passes as never) as unknown as { listNotes: ReturnType<typeof vi.fn>; runNotePass: ReturnType<typeof vi.fn> };
    api.listNotes.mockResolvedValue({ notes: [{ id: "note-ci-n1", bucketId: "ci", stepId: "n1", markdown: "- approved old" }] });
    const proposals = vi.fn(async () => ({ proposals: [{ id: "pn1", item_id: "note:note-ci-n1", bucket_id: "ci", state: "pending", actions: [{ step_id: "n1", kind: "update_note", args: { note_markdown: "- pending newer" } }] }] }));
    const r = await runNotePass({ ...base, api: { ...api, proposals } as never });
    const prompt = (api.runNotePass.mock.calls[0]![0] as { prompt: string }).prompt;
    expect(prompt).toContain("CURRENT NOTE:\n- pending newer\nEND CURRENT NOTE");
    expect(proposals).toHaveBeenCalledWith({ state: "pending", bucket_id: "ci" });
    expect(r.pass.awaiting_approval).toBe(true);
  });
  it("rejects when the thread ends without writing", async () => {
    const passes = vi.fn(async () => ({ passes: [], thread_finished: true, thread_status: "failed" }));
    await expect(runNotePass({ ...base, api: mk(passes as never) })).rejects.toThrow(/finished \(failed\) without writing the note/);
  });
  it("rejects on timeout", async () => {
    const passes = vi.fn(async () => ({ passes: [], thread_finished: false }));
    await expect(runNotePass({ ...base, timeoutMs: 5, api: mk(passes as never) })).rejects.toThrow(/did not write the note/);
  });
});
