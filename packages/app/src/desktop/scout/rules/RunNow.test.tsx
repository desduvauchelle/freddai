import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bucket, Item, Source } from "../types";
import type { Proposal, ScoutAutoApi } from "../auto-api";
import { RunNow } from "./RunNow";
import { resetRunGuardForTests } from "./run-bucket";

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); resetRunGuardForTests(); });

const bucket = {
  id: "nl", name: "Newsletters", enabled: true, priority: 1, sourceIds: ["s1"],
  steps: [{ id: "st1", kind: "unsubscribe", label: "Unsubscribe" }, { id: "st2", kind: "archive", label: "Archive" }],
  examples: { positive: ["i1", "i2", "i3"], negative: [] },
} as unknown as Bucket;
const mk = (id: string, status: string, name: string): Item => ({ id, sourceId: "s1", title: `Subject ${id}`, status, from: { name } } as unknown as Item);
const items = [mk("i1", "new", "Alpha"), mk("i2", "new", "Beta"), mk("i3", "handled", "Gamma"), mk("i4", "new", "Delta")];
const sources = [{ id: "s1", account: "me@gmail.com", label: "Gmail" }] as unknown as Source[];

const prop = (id: string, unsub: "executed" | "failed", undoable = true): Proposal => ({
  id, results: [{ step_id: "st1", claim_id: null, state: unsub, ...(unsub === "failed" ? { error: "No unsubscribe link in the headers" } : {}) }, { step_id: "st2", claim_id: null, state: "executed" }],
  actions: [{ step_id: "st1", kind: "unsubscribe" }, { step_id: "st2", kind: "archive" }], undoable,
} as unknown as Proposal);

function api(over: Partial<Record<string, unknown>> = {}) {
  return {
    state: vi.fn(async () => ({ buckets: [{ bucket_id: "nl", current_revision: "rev-1" }] })),
    runItem: vi.fn(async (p: { item_id: string }) => ({ proposal: prop(`p-${p.item_id}`, p.item_id === "i2" ? "failed" : "executed") })),
    undo: vi.fn(async () => ({})),
    ...over,
  } as unknown as ScoutAutoApi & { state: ReturnType<typeof vi.fn>; runItem: ReturnType<typeof vi.fn>; undo: ReturnType<typeof vi.fn> };
}
const setup = (a = api(), props: Partial<React.ComponentProps<typeof RunNow>> = {}) => {
  const onFinished = vi.fn();
  render(<RunNow bucket={bucket} items={items} sources={sources} auto={{}} api={a} onFinished={onFinished} {...props} />);
  return { a, onFinished };
};

describe("RunNow", () => {
  it("counts only positive examples still in the inbox", () => {
    setup();
    expect((screen.getByRole("button", { name: "Run now on 2 emails" }) as HTMLButtonElement).disabled).toBe(false);
  });
  it("is disabled with a visible reason when there is nothing to run or no host", () => {
    setup(api(), { bucket: { ...bucket, examples: { positive: ["i3"], negative: [] } } as Bucket });
    expect((screen.getByRole("button", { name: "No matching emails to run on" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    setup(api(), { auto: undefined });
    expect((screen.getByRole("button", { name: "Run now on 2 emails" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("run-now-reason").textContent).toMatch(/needs the Scout app/);
  });
  it("asks to confirm with a short line, and Cancel runs nothing", () => {
    const { a } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    expect(screen.getByTestId("run-now-confirm").textContent).toBe("Run on 2 emails? Archives can be undone. Unsubscribes can't be undone.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(a.runItem).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Run now on 2 emails" })).toBeTruthy();
  });
  it("omits the irreversible suffix and never names accounts (a bucket has one inbox)", () => {
    setup(api(), { bucket: { ...bucket, sourceIds: ["s1"], steps: [{ id: "st2", kind: "archive", label: "Archive" }] } as unknown as Bucket });
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    expect(screen.getByTestId("run-now-confirm").textContent).toBe("Run on 2 emails? Archives can be undone.");
  });
  it("shows a spinner and Starting immediately, before the host answers", async () => {
    let release: (v: unknown) => void = () => {};
    const a = api({ state: vi.fn(() => new Promise(r => { release = r; })) });
    setup(a);
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    expect(screen.getByTestId("run-now-progress").textContent).toBe("Starting…");
    expect(document.querySelector(".rn-spin")).toBeTruthy();
    release({ buckets: [{ bucket_id: "nl", current_revision: "rev-1" }] });
    await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
  });
  it("runs items one at a time with the exact params, shows progress, rows, summary and reloads", async () => {
    let release: (v: unknown) => void = () => {};
    const gate = new Promise(r => { release = r; });
    const a = api({ runItem: vi.fn(async (p: { item_id: string }) => { if (p.item_id === "i2") await gate; return { proposal: prop(`p-${p.item_id}`, p.item_id === "i2" ? "failed" : "executed") }; }) });
    const { onFinished } = setup(a);
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(screen.getByTestId("run-now-progress").textContent).toBe("Running 2 of 2: Beta, \"Subject i2\""));
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
    expect(a.runItem).toHaveBeenCalledTimes(2);
    const first = a.runItem.mock.calls[0][0];
    expect(first).toMatchObject({ bucket_id: "nl", revision: "rev-1", item_id: "i1" });
    expect(first.request_id).toMatch(/^scout-run-nl-i1-.+/);
    release(null);
    await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
    expect(screen.getByTestId("run-row-i1").textContent).toContain("✓ unsubscribed");
    expect(screen.getByTestId("run-row-i2").textContent).toContain("⚠ unsubscribe not possible");
    expect(screen.getByTestId("run-row-i2").textContent).toContain("✓ archived");
    expect(screen.getByTestId("run-now-summary").textContent).toBe("2 archived · 1 unsubscribed · 1 unsubscribe not possible");
    expect(onFinished).toHaveBeenCalledTimes(1);
  });
  it("shows a host error on a row without stopping the run", async () => {
    const a = api({ runItem: vi.fn(async (p: { item_id: string }) => { if (p.item_id === "i1") throw new Error("boom"); return { proposal: prop("p2", "executed") }; }) });
    setup(a);
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(screen.getByTestId("run-now-summary").textContent).toContain("1 failed"));
    expect(screen.getByTestId("run-row-i1").textContent).toContain("✗ boom");
  });
  it("Undo all calls scout_auto_undo for each undoable proposal", async () => {
    const { a, onFinished } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => screen.getByRole("button", { name: "Undo all" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo all" }));
    await waitFor(() => expect(a.undo).toHaveBeenCalledTimes(2));
    expect(a.undo.mock.calls.map(c => c[0])).toEqual(["p-i1", "p-i2"]);
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId("run-now-summary").textContent).toMatch(/Undone for 2 emails/);
  });
  it("shows the state error with Retry, and retries", async () => {
    const state = vi.fn().mockRejectedValueOnce(new Error("host restarting")).mockResolvedValue({ buckets: [{ bucket_id: "nl", current_revision: "rev-2" }] });
    const a = api({ state });
    setup(a);
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("host restarting"));
    expect(a.runItem).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(a.runItem).toHaveBeenCalledTimes(2));
    expect(a.runItem.mock.calls[0][0].revision).toBe("rev-2");
  });

  describe("note step", () => {
    const noteBucket = { ...bucket, steps: [{ id: "n1", kind: "update_note", label: "Keep a note updated", detail: "one line per failure", noteTitle: "CI failures" }, { id: "st2", kind: "archive", label: "Archive" }] } as unknown as Bucket;
    const passRow = { thread: "t1", bucket_id: "nl", step_id: "n1", note_id: "note-nl-n1", title: "CI failures", summary: "2 failures added", changed: true, restore_at: 0, at: 1 };
    const noteApi = (over: Partial<Record<string, unknown>> = {}) => api({
      listNotes: vi.fn(async () => ({ notes: [{ id: "note-nl-n1", bucketId: "nl", stepId: "n1", markdown: "- old" }] })),
      runNotePass: vi.fn(async () => ({ thread: "t1", run_id: "r1" })),
      notePasses: vi.fn(async () => ({ passes: [passRow], thread_finished: true, thread_status: "done" })),
      ...over,
    });
    const click = () => { fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" })); fireEvent.click(screen.getByRole("button", { name: "Run now" })); };
    const itemsWithBody = items.map(i => ({ ...i, receivedAt: 1, data: { kind: "email", account: "me@gmail.com", thread: [{ id: "m", from: {}, at: 1, body: `Build failed in ${i.id}` }] } })) as unknown as Item[];

    it("runs ONE note pass for all emails, before the per-email mail steps, and shows the result", async () => {
      const order: string[] = [];
      const a = noteApi({
        runNotePass: vi.fn(async () => { order.push("note"); return { thread: "t1", run_id: "r1" }; }),
        runItem: vi.fn(async (p: { item_id: string }) => { order.push(`item-${p.item_id}`); return { proposal: prop(`p-${p.item_id}`, "executed") }; }),
      });
      setup(a, { bucket: noteBucket, items: itemsWithBody });
      expect(screen.queryByTestId("run-now-confirm")).toBeNull();
      click();
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(a.runNotePass).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["note", "item-i1", "item-i2"]);
      const call = (a.runNotePass as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call).toMatchObject({ bucket_id: "nl" });
      expect(call.prompt).toContain("Build failed in i1");
      expect(call.prompt).toContain("Build failed in i2");
      expect(call.prompt).toContain("- old");
      expect(call.prompt).toContain("one line per failure");
      expect(screen.getByTestId("run-now-notes").textContent).toContain('Note "CI failures" updated: 2 failures added');
      expect(screen.getByTestId("run-now-summary").textContent).toContain("1 note updated");
    });
    it("shows 'Updating note…' while the pass runs", async () => {
      let release: (v: unknown) => void = () => {};
      const a = noteApi({ runNotePass: vi.fn(() => new Promise(r => { release = r; })) });
      setup(a, { bucket: noteBucket, items: itemsWithBody });
      click();
      await waitFor(() => expect(screen.getByTestId("run-now-progress").textContent).toBe("Updating note: \"CI failures\" from 2 emails…"));
      expect(a.runItem).not.toHaveBeenCalled();
      release({ thread: "t1", run_id: "r1" });
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
    });
    it("surfaces a failed note pass loudly and still runs the mail steps", async () => {
      const a = noteApi({ notePasses: vi.fn(async () => ({ passes: [], thread_finished: true, thread_status: "failed" })) });
      setup(a, { bucket: noteBucket, items: itemsWithBody });
      click();
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      const alert = screen.getByTestId("run-now-notes");
      expect(alert.textContent).toContain('Note "CI failures" was NOT updated');
      expect(alert.textContent).toContain("without writing the note");
      expect(alert.textContent).toContain("The mail steps still ran.");
      expect(a.runItem).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("run-now-summary").textContent).toContain("1 note failed");
    });
    it("a note-only bucket runs just the pass", async () => {
      const a = noteApi();
      setup(a, { bucket: { ...noteBucket, steps: [noteBucket.steps[0]] } as Bucket, items: itemsWithBody });
      click();
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(a.runNotePass).toHaveBeenCalledTimes(1);
      expect(a.runItem).not.toHaveBeenCalled();
    });
    it("a bucket without a note step never starts a note agent", async () => {
      const a = noteApi();
      setup(a);
      click();
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(a.runNotePass).not.toHaveBeenCalled();
    });
  });

  describe("reasons instead of a bare 'Nothing ran'", () => {
    it("summarises already-handled examples in one neutral line, never as 'Not run' rows", () => {
      setup();
      expect(screen.queryByTestId("run-skip-i3")).toBeNull();
      const line = screen.getByTestId("run-now-handled");
      expect(line.textContent).toBe("1 already handled");
      expect(line.className).toContain("rn-neutral");
      expect(screen.getByTestId("run-now-skipped").textContent).not.toContain("Not run");
    });
    it("collapses examples that left the inbox into one neutral line, never one row each", () => {
      const b = { ...bucket, examples: { positive: ["i1", "gone", "gone2", "gone3"], negative: [] } } as unknown as Bucket;
      setup(api(), { bucket: b });
      expect(screen.queryByTestId("run-skip-gone")).toBeNull();
      const line = screen.getByTestId("run-now-gone");
      expect(line.textContent).toBe("3 examples are no longer in your inbox — nothing to do.");
      expect(line.className).toContain("rn-neutral");
      expect(line.className).not.toContain("rn-warn");
    });
    it("uses the singular for one example and omits the line for none", () => {
      const one = { ...bucket, examples: { positive: ["i1", "gone"], negative: [] } } as unknown as Bucket;
      setup(api(), { bucket: one });
      expect(screen.getByTestId("run-now-gone").textContent).toBe("1 example is no longer in your inbox — nothing to do.");
    });
    it("shows no gone line when nothing left the inbox", () => {
      setup();
      expect(screen.queryByTestId("run-now-gone")).toBeNull();
    });
    it("explains when the steps cannot act on an email (log only) and never says just 'Nothing ran'", async () => {
      const b = { ...bucket, steps: [{ id: "s1", kind: "log", label: "Log it" }], examples: { positive: ["i1"], negative: [] } } as unknown as Bucket;
      const a = api();
      setup(a, { bucket: b });
      expect(screen.getByTestId("run-now-steps-note").textContent).toContain("Log it");
      fireEvent.click(screen.getByRole("button", { name: "Run now on 1 emails" }));
      fireEvent.click(screen.getByRole("button", { name: "Run now" }));
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(screen.getByTestId("run-now-summary").textContent).toBe("Nothing ran: see why below.");
      expect(screen.getByTestId("run-now-steps-note")).toBeTruthy();
      expect(a.runItem).not.toHaveBeenCalled();
    });
    it("says when there are no enabled steps", () => {
      const b = { ...bucket, steps: [{ id: "s1", kind: "archive", label: "Archive", enabled: false }] } as unknown as Bucket;
      setup(api(), { bucket: b });
      expect(screen.getByTestId("run-now-steps-note").textContent).toContain("no enabled steps");
    });
    it("describes a run whose steps changed nothing", async () => {
      const a = api({ runItem: vi.fn(async () => ({ proposal: { id: "p", results: [{ step_id: "st1", claim_id: null, state: "skipped" }], actions: [], undoable: false } })) });
      setup(a, { bucket: { ...bucket, examples: { positive: ["i1"], negative: [] } } as unknown as Bucket });
      fireEvent.click(screen.getByRole("button", { name: "Run now on 1 emails" }));
      fireEvent.click(screen.getByRole("button", { name: "Run now" }));
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(screen.getByTestId("run-now-summary").textContent).toContain("Ran on 1 email");
    });
    it("shows a host error as an error, not 'Nothing ran'", async () => {
      const a = api({ runItem: vi.fn(async () => { throw new Error("host exploded"); }) });
      setup(a, { bucket: { ...bucket, examples: { positive: ["i1"], negative: [] } } as unknown as Bucket });
      fireEvent.click(screen.getByRole("button", { name: "Run now on 1 emails" }));
      fireEvent.click(screen.getByRole("button", { name: "Run now" }));
      await waitFor(() => expect(screen.getByTestId("run-row-i1").textContent).toContain("host exploded"));
      expect(screen.getByTestId("run-now-summary").textContent).toBe("1 failed");
    });
  });

  it("lists each email once: the post-run reload does not re-list them as 'Not run: already handled'", async () => {
    const a = api();
    const onFinished = vi.fn();
    const props = { bucket, sources, auto: {}, api: a, onFinished };
    const { rerender } = render(<RunNow {...props} items={items} />);
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
    // The reload after the run: the processed emails are now "handled".
    rerender(<RunNow {...props} items={items.map(i => ({ ...i, status: "handled" }))} />);
    expect(screen.getByTestId("run-row-i1")).toBeTruthy();
    expect(screen.queryByTestId("run-skip-i1")).toBeNull();
    expect(screen.queryByTestId("run-skip-i2")).toBeNull();
    expect(screen.getAllByText(/Subject i1/)).toHaveLength(1);
    expect(a.runItem).toHaveBeenCalledTimes(2);
    // After closing, the count reflects the refreshed inbox.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "No matching emails to run on" })).toBeTruthy();
  });
  it("starts only once when Run now is clicked twice", async () => {
    let release: (v: unknown) => void = () => {};
    const gate = new Promise(r => { release = r; });
    const a = api({ runItem: vi.fn(async (p: { item_id: string }) => { await gate; return { proposal: prop(`p-${p.item_id}`, "executed") }; }) });
    setup(a);
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    const go = screen.getByRole("button", { name: "Run now" });
    fireEvent.click(go); fireEvent.click(go);
    release(null);
    await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
    expect(a.state).toHaveBeenCalledTimes(1);
    expect(a.runItem).toHaveBeenCalledTimes(2);
  });
  it("shows the queue with per-email marks from the start and the current email while running", async () => {
    let release: (v: unknown) => void = () => {};
    const gate = new Promise(r => { release = r; });
    const a = api({ runItem: vi.fn(async (p: { item_id: string }) => { if (p.item_id === "i2") await gate; return { proposal: prop(`p-${p.item_id}`, "executed") }; }) });
    setup(a);
    fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(screen.getByTestId("run-queue-i2").getAttribute("data-state")).toBe("running"));
    expect(screen.getByTestId("run-queue-i1").getAttribute("data-state")).toBe("ok");
    expect(screen.getByTestId("run-queue-i2").textContent).toContain("Unsubscribe, Archive");
    release(null);
    await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
  });
  it("names the note step while the note pass runs", async () => {
    let release: (v: unknown) => void = () => {};
    const noteBucket = { ...bucket, steps: [{ id: "n1", kind: "update_note", label: "Keep a note updated", detail: "keep it", noteTitle: "Robinhood" }] } as unknown as Bucket;
    const a = api({ listNotes: vi.fn(() => new Promise(r => { release = r; })) });
    setup(a, { bucket: noteBucket });
    fireEvent.click(screen.getByRole("button", { name: /Run now on \d+ emails/ }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(screen.getByTestId("run-now-progress").textContent).toMatch(/Updating note: "Robinhood" from 2 emails/));
    release(null);
  });

  describe("Baby monitor bucket", () => {
    const training = { buckets: { nl: { mode: "training" } } };
    const awaiting = (id: string): unknown => ({ proposal: { id: `p-${id}`, state: "pending", results: [], actions: [{ step_id: "st2", kind: "archive" }], approval_origin: "none" } as unknown as Proposal, run: null, awaiting_approval: true, held_reason: "Training: waits for your approval" });
    it("labels the button and hint honestly", () => {
      setup(api(), { auto: training });
      expect(screen.getByRole("button", { name: "Propose actions for 2 matching emails" })).toBeTruthy();
      expect(screen.getByTestId("run-now-training-hint").textContent).toBe("Baby monitor: mail actions wait for your approval.");
      expect(screen.queryByRole("button", { name: /Run now on/ })).toBeNull();
    });
    it("shows Waiting for your approval (not done), tolerates run: null, and links to the to-check list", async () => {
      const a = api({ runItem: vi.fn(async (p: { item_id: string }) => awaiting(p.item_id)) });
      const onReviewProposals = vi.fn();
      const { onFinished } = setup(a, { auto: training, onReviewProposals });
      fireEvent.click(screen.getByRole("button", { name: "Propose actions for 2 matching emails" }));
      expect(screen.getByTestId("run-now-confirm").textContent).toMatch(/Mail actions do not run/);
      fireEvent.click(screen.getByRole("button", { name: "Propose actions" }));
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(screen.getByTestId("run-row-i1").textContent).toContain("Waiting for your approval");
      expect(screen.getByTestId("run-row-i1").textContent).not.toMatch(/✓|archived|done/);
      expect(screen.getByTestId("run-now-summary").textContent).toBe("2 waiting for your approval");
      expect(screen.queryByRole("button", { name: "Undo all" })).toBeNull();
      expect(onFinished).toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("run-now-review"));
      expect(onReviewProposals).toHaveBeenCalledTimes(1);
    });
    it("note bucket: says the note pass does run but the note only changes on approval, and reports an awaiting pass as waiting (not updated / unchanged)", async () => {
      const noteBucket = { ...bucket, steps: [{ id: "n1", kind: "update_note", label: "Keep a note updated", detail: "keep it", noteTitle: "CI failures" }] } as unknown as Bucket;
      const awaitingRow = { thread: "t1", bucket_id: "nl", step_id: "n1", note_id: "note-nl-n1", title: "CI failures", summary: "2 failures", changed: false, restore_at: null, at: 1, awaiting_approval: true, proposal_id: "p9", held_reason: "Training: waits for your approval" };
      const a = api({
        listNotes: vi.fn(async () => ({ notes: [{ id: "note-nl-n1", bucketId: "nl", stepId: "n1", markdown: "- old" }] })),
        runNotePass: vi.fn(async () => ({ thread: "t1", run_id: "r1" })),
        notePasses: vi.fn(async () => ({ passes: [awaitingRow], thread_finished: true, thread_status: "done" })),
      });
      const withBody = items.map(i => ({ ...i, receivedAt: 1, data: { kind: "email", account: "me@gmail.com", thread: [{ id: "m", from: {}, at: 1, body: `Build failed in ${i.id}` }] } })) as unknown as Item[];
      setup(a, { bucket: noteBucket, auto: training, items: withBody });
      expect(screen.getByTestId("run-now-training-hint").textContent).toMatch(/note is drafted now but only changes when you approve/);
      fireEvent.click(screen.getByRole("button", { name: "Propose a note update from 2 matching emails" }));
      const confirm = screen.getByTestId("run-now-confirm").textContent ?? "";
      expect(confirm).toMatch(/A note pass does run/);
      expect(confirm).not.toMatch(/Nothing runs/);
      fireEvent.click(screen.getByRole("button", { name: "Propose update" }));
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(screen.getByTestId("run-now-summary").textContent).toBe("1 note update waiting for your approval");
      expect(screen.getByTestId("run-now-notes").textContent).toContain("the note changes only when you approve it");
      expect(screen.getByTestId("run-now-notes").textContent).not.toMatch(/unchanged|was updated/);
    });
    it("shows each host rejection per email, never swallowed", async () => {
      const a = api({ runItem: vi.fn(async (p: { item_id: string }) => { if (p.item_id === "i1") throw new Error("This email's account is not one of the bucket's accounts."); throw new Error("The bucket is paused."); }) });
      setup(a, { auto: training });
      fireEvent.click(screen.getByRole("button", { name: "Propose actions for 2 matching emails" }));
      fireEvent.click(screen.getByRole("button", { name: "Propose actions" }));
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(screen.getByTestId("run-row-i1").textContent).toContain("✗ This email's account is not one of the bucket's accounts.");
      expect(screen.getByTestId("run-row-i2").textContent).toContain("✗ The bucket is paused.");
      expect(screen.getByTestId("run-now-summary").textContent).toBe("2 failed");
    });
    it("a normal run result with run: null does not throw", async () => {
      const a = api({ runItem: vi.fn(async (p: { item_id: string }) => ({ proposal: prop(`p-${p.item_id}`, "executed"), run: null })) });
      setup(a);
      fireEvent.click(screen.getByRole("button", { name: "Run now on 2 emails" }));
      fireEvent.click(screen.getByRole("button", { name: "Run now" }));
      await waitFor(() => expect(screen.getByTestId("run-now-summary")).toBeTruthy());
      expect(screen.getByTestId("run-row-i1").textContent).toContain("✓ archived");
    });
  });
});
