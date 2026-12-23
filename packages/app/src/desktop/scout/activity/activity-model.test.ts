import { describe, expect, it } from "vitest";
import { activitySummary, buildActivity, filterActivity, NO_FILTER } from "./activity-model";
import { waitingForRead } from "../rules/run-log-model";
import { makeProposal, sendAction, logAction } from "../fixture-proposals";
import { makeTestState } from "../overview/test-state";
import type { NotePass } from "../auto-api";

const s = makeTestState();
const base = { buckets: s.buckets.buckets, items: s.items.items, sources: s.items.sources };
const T = 1_800_000_000_000;
const executed = makeProposal({ id: "ok", item_id: "i1", bucket_id: "b1", state: "executed", created_at: T - 1000, actions: [sendAction("s1", "a", "b"), logAction("s2", "c")],
  results: [{ step_id: "s1", claim_id: null, state: "executed" }, { step_id: "s2", claim_id: null, state: "executed" }] });
const failed = makeProposal({ id: "bad", item_id: "i3", bucket_id: "b2", state: "failed", created_at: T - 5000, actions: [sendAction("s1", "a", "b")],
  results: [{ step_id: "s1", claim_id: null, state: "failed", error: "Gmail said 403: insufficient scope\nsecond line" }] });
const waiting = makeProposal({ id: "wait", item_id: "i8", bucket_id: "b1", state: "pending", created_at: T - 2000, actions: [sendAction("s1", "a", "b")] });
const pass: NotePass = { thread: "t1", bucket_id: "b2", step_id: "n1", note_id: "n", title: "Weekly", summary: "added 2", changed: true, restore_at: null, at: T - 3000 };

describe("held_reason on a settled proposal", () => {
  it("an executed proposal that still carries held_reason reads as done, never as waiting; a pending one with it still waits", () => {
    const done = makeProposal({ ...executed, id: "held-done", held_reason: "Recipient is outside your domain" });
    const pending = makeProposal({ id: "held-wait", item_id: "i1", bucket_id: "b1", state: "pending", created_at: T - 2000, actions: [sendAction("s1", "a", "b")], held_reason: "Recipient is outside your domain" });
    const rows = buildActivity({ ...base, proposals: [done, pending], passes: [] });
    const d = rows.find(r => r.id === "p-held-done")!;
    expect(d.waiting).toBe(false);
    expect(d.how).not.toBe("Waiting for your OK");
    expect(d.steps.every(st => st.state === "done")).toBe(true);
    const w = rows.find(r => r.id === "p-held-wait")!;
    expect(w.waiting).toBe(true);
    expect(w.how).toBe("Waiting for your OK");
  });
});

describe("buildActivity", () => {
  it("merges proposals, note passes and the sync, newest first", () => {
    const rows = buildActivity({ ...base, proposals: [failed, executed, waiting], passes: [pass], sync: { phase: "failed", message: "offline" }, syncAt: T });
    expect(rows.map(r => r.id)).toEqual(["sync-latest", "p-ok", "p-wait", `n-t1-${T - 3000}`, "p-bad"]);
    expect(rows.map(r => r.at)).toEqual([...rows.map(r => r.at)].sort((a, b) => b - a));
  });
  it("names the bucket, its mailbox label, the sender and subject", () => {
    const [row] = buildActivity({ ...base, proposals: [executed], passes: [] });
    expect(row).toMatchObject({ bucketName: "Support email", subject: "Steven Hyde wants pilot pricing", how: "Automatic" });
    expect(row!.sourceLabel).toBeTruthy();
    expect(row!.sender).toBeTruthy();
  });
  it("falls back to the proposal evidence when the item is gone, and says the bucket was deleted", () => {
    const p = makeProposal({ id: "x", item_id: "gone", bucket_id: "nope", state: "executed", evidence: [{ source: "g", text: "From: Ann <a@x>\nSubject: Hello" }], created_at: T });
    const [row] = buildActivity({ ...base, proposals: [p], passes: [] });
    expect(row).toMatchObject({ sender: "Ann <a@x>", subject: "Hello", bucketName: "Deleted bucket" });
  });
  it("gives each step its state and keeps the FULL error text", () => {
    const rows = buildActivity({ ...base, proposals: [executed, failed, waiting], passes: [] });
    const byId = Object.fromEntries(rows.map(r => [r.id, r]));
    expect(byId["p-ok"]!.steps.map(x => x.state)).toEqual(["done", "done"]);
    expect(byId["p-bad"]!.steps.map(x => x.state)).toEqual(["failed"]);
    expect(byId["p-bad"]!.errors).toEqual(["send_reply: Gmail said 403: insufficient scope\nsecond line"]);
    expect(byId["p-wait"]).toMatchObject({ waiting: true, how: "Waiting for your OK" });
    expect(byId["p-wait"]!.steps.map(x => x.state)).toEqual(["pending"]);
  });
  it("a failed proposal without a step error still carries an error", () => {
    const p = makeProposal({ id: "f2", item_id: "i1", state: "failed", created_at: T, stop_reason: "rule changed" });
    expect(buildActivity({ ...base, proposals: [p], passes: [] })[0]!.errors).toEqual(["rule changed"]);
  });
  it("an impossible unsubscribe is a skipped step with a note, not an error", () => {
    const p = makeProposal({ id: "u", item_id: "i1", state: "partial", created_at: T, actions: [{ ...sendAction("s1", "a", "b"), kind: "unsubscribe" }], results: [{ step_id: "s1", claim_id: null, state: "failed", error: "no link" }] });
    const [row] = buildActivity({ ...base, proposals: [p], passes: [] });
    expect(row!.errors).toEqual([]);
    expect(row!.steps[0]).toMatchObject({ state: "skipped", note: "unsubscribe not possible (no link)" });
  });
  it("sync rows carry per-source, classifier and host errors", () => {
    const [row] = buildActivity({ ...base, proposals: [], passes: [], sync: { phase: "done", result: { syncedAt: T, sources: [{ sourceId: "s-gmail-lc", fetched: 3, newItems: 2 }, { sourceId: "s-github", fetched: 0, newItems: 0, error: "token expired" }], matched: 1, proposed: 1, executed: 0, needsAgent: 0, classifier: { model: "m", considered: 1, assigned: 0, unsure: 0, refused: 0, remaining: 0, error: "quota" }, errors: ["host trouble"] } } });
    expect(row!.errors).toHaveLength(4 - 1);
    expect(row!.errors.join("|")).toMatch(/token expired.*quota.*host trouble/);
    expect(row!.at).toBe(T);
  });
});

it("labels a note pass neutrally: the log records no origin, so manual and after-sync passes look the same", () => {
  const [row] = buildActivity({ ...base, proposals: [], passes: [pass] });
  expect(row!.how).toBe("Note pass");
});

describe("filterActivity and activitySummary", () => {
  const rows = buildActivity({ ...base, proposals: [failed, executed, waiting], passes: [pass] });
  it("errors only keeps rows with an error", () => {
    expect(filterActivity(rows, { ...NO_FILTER, errorsOnly: true }).map(r => r.id)).toEqual(["p-bad"]);
  });
  it("filters by bucket", () => {
    expect(filterActivity(rows, { ...NO_FILTER, bucketId: "b1" }).map(r => r.id)).toEqual(["p-ok", "p-wait"]);
  });
  it("searches sender, subject, bucket and error text, case-insensitively", () => {
    expect(filterActivity(rows, { ...NO_FILTER, query: "INSUFFICIENT scope" }).map(r => r.id)).toEqual(["p-bad"]);
    expect(filterActivity(rows, { ...NO_FILTER, query: "pilot pricing" }).map(r => r.id)).toEqual(["p-ok"]);
    expect(filterActivity(rows, { ...NO_FILTER, query: "zzz" })).toEqual([]);
  });
  it("summary names the last action and counts errors", () => {
    expect(activitySummary(rows)).toEqual({ last: { at: T - 1000, bucketName: "Support email" }, errorCount: 1 });
    expect(activitySummary([])).toEqual({ last: undefined, errorCount: 0 });
  });
});

describe("a run parked until the mail is read (Only after marked as read)", () => {
  const act = (kind: string, step_id: string) => ({ ...sendAction(step_id, "a", "b"), kind });
  const parked = (errorOn?: string) => makeProposal({ id: "parked", item_id: "i1", bucket_id: "b1", state: "executing", created_at: T, actions: [act("notify", "s1"), act("feed", "s2"), act("archive", "s3")],
    results: [
      { step_id: "s1", claim_id: null, state: "executed" },
      { step_id: "s2", claim_id: null, state: "running", evidence: { waiting_for: "read" } },
      { step_id: "s3", claim_id: null, state: "running", evidence: { waiting_for: "read" }, ...(errorOn ? { error: errorOn } : {}) },
    ] });
  it("is labelled Waiting until read, with the notify step done and the others waiting", () => {
    const [row] = buildActivity({ ...base, proposals: [parked()], passes: [] });
    expect(row!.how).toBe("Waiting until read");
    expect(row!.how).not.toBe("Waiting for your OK");
    expect(row!.steps.map(x => x.state)).toEqual(["done", "waiting_read", "waiting_read"]);
    expect(row!.errors).toEqual([]);
    expect(waitingForRead(parked())).toBe(true);
  });
  it("exposes the read-check error while still labelled as waiting", () => {
    const text = "Could not check whether this was read: Gmail said 503";
    const [row] = buildActivity({ ...base, proposals: [parked(text)], passes: [] });
    expect(row!.how).toBe("Waiting until read");
    expect(row!.errors).toEqual([`Archive: ${text}`]);
    expect(row!.steps[2]).toMatchObject({ state: "waiting_read" });
  });
  it("an ordinary executing skill proposal and a Training proposal awaiting approval read exactly as before", () => {
    const skill = makeProposal({ id: "sk", item_id: "i1", bucket_id: "b1", state: "executing", created_at: T, actions: [act("use_skill", "k1")], results: [{ step_id: "k1", claim_id: null, state: "running", evidence: { thread: "t9" } }] });
    expect(waitingForRead(skill)).toBe(false);
    const rows = buildActivity({ ...base, proposals: [skill, waiting], passes: [] });
    const byId = Object.fromEntries(rows.map(r => [r.id, r]));
    expect(byId["p-sk"]).toMatchObject({ how: "Waiting for your OK", waiting: true });
    expect(byId["p-sk"]!.steps.map(x => x.state)).toEqual(["running"]);
    expect(byId["p-wait"]).toMatchObject({ how: "Waiting for your OK", waiting: true });
    expect(byId["p-wait"]!.steps.map(x => x.state)).toEqual(["pending"]);
  });
});
