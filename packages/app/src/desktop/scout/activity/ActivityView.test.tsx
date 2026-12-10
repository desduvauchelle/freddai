// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityView } from "./ActivityView";
import { makeProposal, sendAction } from "../fixture-proposals";
import { makeTestState } from "../overview/test-state";
import type { NotePass } from "../auto-api";

afterEach(cleanup);
const T = 1_800_000_000_000;
const state = makeTestState();
const ok = makeProposal({ id: "ok", item_id: "i1", bucket_id: "b1", state: "executed", created_at: T - 1000, actions: [sendAction("s1", "a", "b")], results: [{ step_id: "s1", claim_id: null, state: "executed" }] });
const bad = makeProposal({ id: "bad", item_id: "i3", bucket_id: "b2", state: "failed", created_at: T - 5000, actions: [sendAction("s1", "a", "b")], results: [{ step_id: "s1", claim_id: null, state: "failed", error: "Gmail said 403\nfull detail here" }] });
const pass: NotePass = { thread: "t1", bucket_id: "b2", step_id: "n1", note_id: "n", title: "Weekly", summary: null, changed: false, restore_at: null, at: T - 3000 };
const api = (over: Partial<{ proposals: () => Promise<unknown>; notePasses: () => Promise<unknown> }> = {}) => ({
  proposals: vi.fn(over.proposals ?? (async () => ({ proposals: [bad, ok] }))), notePasses: vi.fn(over.notePasses ?? (async () => ({ passes: [pass] }))),
}) as unknown as Parameters<typeof ActivityView>[0]["api"];
const show = (a = api(), over: Partial<Parameters<typeof ActivityView>[0]> = {}) => render(<ActivityView state={state} api={a} onOpenBucket={vi.fn()} {...over} />);

describe("ActivityView", () => {
  it("loads every bucket in one call each (no bucket id) and lists newest first", async () => {
    const a = api(); show(a);
    await screen.findByTestId("activity-row-p-ok");
    expect(a.proposals).toHaveBeenCalledWith({}); expect(a.notePasses).toHaveBeenCalledWith({});
    const ids = screen.getAllByTestId(/^activity-row-/).map(e => e.getAttribute("data-testid"));
    expect(ids).toEqual(["activity-row-p-ok", `activity-row-n-t1-${T - 3000}`, "activity-row-p-bad"]);
    expect(screen.getByTestId("activity-summary").textContent).toMatch(/Last action .* in Support email · 1 error$/);
  });

  it("shows a load failure on the page, never the empty state", async () => {
    show(api({ proposals: async () => { throw new Error("host down"); } }));
    const alert = await screen.findByTestId("activity-load-error");
    expect(alert.textContent).toMatch(/Could not load runs: host down/);
    expect(screen.queryByTestId("activity-empty")).toBeNull();
    expect(screen.getByTestId("activity-row-n-t1-" + (T - 3000))).toBeTruthy(); // the half that loaded still shows
  });

  it("both calls failing shows both errors", async () => {
    show(api({ proposals: async () => { throw new Error("a"); }, notePasses: async () => { throw new Error("b"); } }));
    expect(await screen.findAllByTestId("activity-load-error")).toHaveLength(2);
  });

  it("says 'Nothing has run yet' only when the load worked and there is nothing", async () => {
    show(api({ proposals: async () => ({ proposals: [] }), notePasses: async () => ({ passes: [] }) }));
    expect((await screen.findByTestId("activity-empty")).textContent).toBe("Nothing has run yet");
  });

  it("Errors only, bucket filter and search narrow the list", async () => {
    show(); await screen.findByTestId("activity-row-p-ok");
    fireEvent.click(screen.getByRole("button", { name: "Errors only" }));
    expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.change(screen.getByLabelText("Filter by bucket"), { target: { value: "b1" } });
    expect(screen.getAllByTestId(/^activity-row-/)).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("Filter by bucket"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Search activity"), { target: { value: "zzz" } });
    expect(screen.getByTestId("activity-no-match")).toBeTruthy();
  });

  it("failed rows show the first error line and expand to the full, selectable text", async () => {
    show(); const row = within(await screen.findByTestId("activity-row-p-bad"));
    expect(row.queryByTestId("activity-error-text")).toBeNull();
    fireEvent.click(row.getByRole("button", { name: /Show full error/ }));
    expect(row.getByTestId("activity-error-text").textContent).toBe("send_reply: Gmail said 403\nfull detail here");
    expect(row.getByRole("button", { name: "Copy error" })).toBeTruthy();
  });

  it("clicking the bucket name opens that bucket", async () => {
    const open = vi.fn(); show(api(), { onOpenBucket: open });
    fireEvent.click(within(await screen.findByTestId("activity-row-p-ok")).getByRole("button", { name: "Open bucket Support email" }));
    expect(open).toHaveBeenCalledWith("b1");
  });

  it("shows the latest sync (and its error) as a row, and sample data never calls the host", async () => {
    const a = api();
    show(a, { sampleProposals: [ok], sync: { phase: "failed", message: "Gmail unreachable" }, syncAt: T });
    expect(await screen.findByTestId("activity-row-sync-latest")).toBeTruthy();
    expect(screen.getByTestId("activity-error").textContent).toMatch(/Gmail unreachable/);
    expect(a.proposals).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("activity-row-p-ok")).toBeTruthy());
  });
});
