import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Item } from "../types";
import type { Proposal, ScoutAutoApi } from "../auto-api";
import { RunLog } from "./RunLog";

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const items = [{ id: "i1", title: "Weekly digest", from: { name: "Alpha" } }] as unknown as Item[];
const P = (o: Partial<Proposal>): Proposal => ({
  id: "p", request_id: "r", issue_id: "x", bucket_id: "b", bucket_revision: "1", item_id: "i1", evidence: [], actions: [{ step_id: "s1", kind: "unsubscribe" }, { step_id: "s2", kind: "archive" }],
  stop_reason: null, state: "executed", created_at: 1000, decided_at: 1000, approved_revision: null, run_thread: null,
  results: [{ step_id: "s1", claim_id: null, state: "failed", error: "No link" }, { step_id: "s2", claim_id: null, state: "executed" }], ...o,
} as unknown as Proposal);
const mkApi = (proposals: Proposal[], over: Record<string, unknown> = {}) => ({
  proposals: vi.fn(async () => ({ proposals })), notePasses: vi.fn(async () => ({ passes: [] })), undo: vi.fn(async () => ({})), ...over,
}) as unknown as ScoutAutoApi & { proposals: ReturnType<typeof vi.fn>; undo: ReturnType<typeof vi.fn> };

describe("RunLog", () => {
  it("shows empty state", async () => {
    render(<RunLog bucketId="b" items={items} api={mkApi([])} />);
    await waitFor(() => expect(screen.getByTestId("run-log-empty").textContent).toBe("Nothing has run yet."));
  });
  it("renders manual and training rows newest first with step icons and errors", async () => {
    const a = mkApi([
      P({ id: "old", created_at: 1000, manual: true }),
      P({ id: "new", created_at: 2000, decided_by: "user", item_id: "gone", evidence: [{ source: "mail", text: "From: Zed\nSubject: Hello" }], results: [{ step_id: "s1", claim_id: null, state: "executed" }, { step_id: "s2", claim_id: null, state: "skipped" }] }),
    ]);
    render(<RunLog bucketId="b" items={items} api={a} />);
    await waitFor(() => screen.getByTestId("log-row-new"));
    expect(a.proposals).toHaveBeenCalledWith({ bucket_id: "b" });
    const rows = screen.getAllByTestId(/log-row-/);
    expect(rows.map(r => r.getAttribute("data-testid"))).toEqual(["log-row-new", "log-row-old"]);
    expect(rows[0].textContent).toContain("Zed");
    expect(rows[0].textContent).toContain("Hello");
    expect(rows[0].textContent).toContain("Baby monitor · approved by you");
    expect(rows[0].textContent).toContain("✓ unsubscribe");
    expect(rows[0].textContent).toContain("— archive skipped");
    expect(rows[1].textContent).toContain("Alpha");
    expect(rows[1].textContent).toContain("Weekly digest");
    expect(rows[1].textContent).toContain("Manual run");
    expect(rows[1].textContent).toContain("⚠ unsubscribe not possible (No link)");
  });
  it("shows waiting for pending proposals", async () => {
    render(<RunLog bucketId="b" items={items} api={mkApi([P({ state: "pending", results: [] })])} />);
    await waitFor(() => expect(screen.getByText("Waiting for your OK")).toBeTruthy());
  });
  it("Undo calls the api and refreshes", async () => {
    const a = mkApi([P({ id: "u", undoable: true, manual: true })]);
    const onUndone = vi.fn();
    render(<RunLog bucketId="b" items={items} api={a} onUndone={onUndone} />);
    await waitFor(() => screen.getByRole("button", { name: "Undo" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(a.undo).toHaveBeenCalledWith("u"));
    await waitFor(() => expect(a.proposals).toHaveBeenCalledTimes(2));
    expect(onUndone).toHaveBeenCalled();
  });
  it("paginates 20 at a time", async () => {
    const many = Array.from({ length: 25 }, (_, i) => P({ id: `m${i}`, created_at: i }));
    render(<RunLog bucketId="b" items={items} api={mkApi(many)} />);
    await waitFor(() => screen.getByRole("button", { name: "Show more" }));
    expect(screen.getAllByTestId(/log-row-/)).toHaveLength(20);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getAllByTestId(/log-row-/)).toHaveLength(25);
  });
  it("lists note passes with the title and summary", async () => {
    const notePasses = vi.fn(async () => ({ passes: [
      { thread: "t1", bucket_id: "b", step_id: "s", note_id: "n", title: "CI failures", summary: "3 new failures", changed: true, restore_at: 0, at: 5000 },
      { thread: "t0", bucket_id: "b", step_id: "s", note_id: "n", title: "CI failures", summary: "nothing new", changed: false, restore_at: null, at: 4000 },
    ] }));
    render(<RunLog bucketId="b" items={items} api={mkApi([], { notePasses })} />);
    await waitFor(() => screen.getByTestId("log-note-t1"));
    expect(screen.getByTestId("log-note-t1").textContent).toContain('Note "CI failures" updated: 3 new failures');
    expect(screen.getByTestId("log-note-t0").textContent).toContain('Note "CI failures" unchanged: nothing new');
    expect(notePasses).toHaveBeenCalledWith({ bucket_id: "b" });
    expect(screen.queryByTestId("run-log-empty")).toBeNull();
  });
  it("a note pass awaiting approval reads 'waiting for your approval', not 'unchanged'; it turns into approved once the proposal ran", async () => {
    const awaiting = { thread: "t2", bucket_id: "b", step_id: "s", note_id: "n", title: "CI failures", summary: "2 new", changed: false, restore_at: null, at: 6000, awaiting_approval: true, proposal_id: "pn1", held_reason: "Training: waits for your approval" };
    const pendingNote = P({ id: "pn1", item_id: "note:n", state: "pending", actions: [{ step_id: "s", kind: "update_note", tool: null, support: "internal", account: null, destination: null, args: { note_markdown: "- x" }, args_hash: "h" }] });
    render(<RunLog bucketId="b" items={items} api={mkApi([pendingNote], { notePasses: vi.fn(async () => ({ passes: [awaiting] })) })} />);
    await waitFor(() => screen.getByTestId("log-note-t2"));
    expect(screen.getByTestId("log-note-t2").textContent).toContain('Note "CI failures": update proposed, waiting for your approval: 2 new');
    expect(screen.getByTestId("log-note-t2").textContent).not.toMatch(/unchanged/);
    expect(screen.getByTestId("log-row-pn1").textContent).toContain("Note update");
    cleanup();
    render(<RunLog bucketId="b" items={items} api={mkApi([{ ...pendingNote, state: "executed" }], { notePasses: vi.fn(async () => ({ passes: [awaiting] })) })} />);
    await waitFor(() => screen.getByTestId("log-note-t2"));
    expect(screen.getByTestId("log-note-t2").textContent).toContain("proposed update approved");
  });
  it("shows error in alert and retries", async () => {
    const proposals = vi.fn().mockRejectedValueOnce(new Error("host down")).mockResolvedValue({ proposals: [] });
    render(<RunLog bucketId="b" items={items} api={mkApi([], { proposals })} />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("host down"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => screen.getByTestId("run-log-empty"));
  });
});
