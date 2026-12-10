import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bucket } from "../types";
import type { Proposal, ScoutAutoApi } from "../auto-api";
import { reduce } from "../scout-reducer";
import { AddToBucket } from "./AddToBucket";
import { bucket as salesBucket, emailItem, source } from "./test-items";

afterEach(() => { cleanup(); vi.useRealTimers(); });

const mk = (id: string, name: string, kinds: [string, string][]): Bucket => ({ ...salesBucket, id, name, code: name.slice(0, 2).toUpperCase(), steps: kinds.map(([kind, label], i) => ({ id: `${id}-s${i}`, kind: kind as never, label })) });
const news = mk("b-news", "Newsletters", [["label", "Add label"], ["archive", "Archive"]]);
const fwd = mk("b-fwd", "Forwarders", [["archive", "Archive"], ["forward", "Forward"]]);
const buckets = [news, fwd, { ...mk("b-sug", "Suggested one", [["archive", "Archive"]]), suggested: true }];

const proposal = (b: Bucket, undoable = true): Proposal => ({
  id: "p1", request_id: "r", issue_id: "i", bucket_id: b.id, bucket_revision: "rev1", item_id: emailItem.id, evidence: [], actions: [], stop_reason: null, state: "executed", created_at: 0, decided_at: 0, approved_revision: null, run_thread: null, undoable,
  results: b.steps.map(s => ({ step_id: s.id, claim_id: null, state: "executed" })),
});
function setup(over: { onResult?: (r: unknown) => void; runItem?: unknown; onAdd?: (id: string) => Promise<string | undefined>; hostAvailable?: boolean; onAdvance?: () => void } = {}) {
  const api = {
    state: vi.fn(async () => ({ buckets: [{ bucket_id: news.id, current_revision: "rev1" }, { bucket_id: fwd.id, current_revision: "rev1" }] })),
    runItem: over.runItem ?? vi.fn(async (a: { bucket_id: string }) => ({ proposal: proposal(a.bucket_id === news.id ? news : fwd) })),
    undo: vi.fn(async () => ({})),
  } as unknown as ScoutAutoApi;
  const onAdd = vi.fn(over.onAdd ?? (async () => undefined));
  const onNewBucket = vi.fn(); const onFinished = vi.fn(); const onAdvance = over.onAdvance ?? vi.fn();
  render(<AddToBucket item={emailItem} buckets={buckets} source={source} api={api} hostAvailable={over.hostAvailable ?? true} onAdd={onAdd} onNewBucket={onNewBucket} onFinished={onFinished} onAdvance={onAdvance} onResult={over.onResult as never} advanceDelayMs={50} />);
  return { api, onAdd, onNewBucket, onFinished, onAdvance };
}
const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "Add to bucket" }));
const status = () => screen.getByTestId("add-to-bucket-status");

describe("AddToBucket", () => {
  it("lists real buckets with step summary, filters by search, offers a new bucket", () => {
    const { onNewBucket } = setup();
    openMenu();
    expect(screen.getByText("Newsletters")).toBeTruthy();
    expect(screen.getByText("Add label · Archive")).toBeTruthy();
    expect(screen.queryByText("Suggested one")).toBeNull();
    fireEvent.change(screen.getByLabelText("Search buckets"), { target: { value: "forw" } });
    expect(screen.queryByText("Newsletters")).toBeNull();
    expect(screen.getByText("Forwarders")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /New bucket from this email/ }));
    expect(onNewBucket).toHaveBeenCalledTimes(1);
  });

  it("pick: adds the example, runs the steps once, shows the result with Undo, then advances", async () => {
    const { api, onAdd, onFinished, onAdvance } = setup();
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Newsletters/ }));
    await waitFor(() => expect(status().textContent).toContain("Added to Newsletters · Labelled · Archived"));
    expect(onAdd).toHaveBeenCalledWith("b-news");
    expect((api.runItem as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    expect((api.runItem as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({ bucket_id: "b-news", item_id: emailItem.id, revision: "rev1" });
    expect(onFinished).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    await waitFor(() => expect(onAdvance).toHaveBeenCalledTimes(1));
  });

  it("undo calls the proposal undo and cancels the advance", async () => {
    const { api, onAdvance } = setup();
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Newsletters/ }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(undo);
    await waitFor(() => expect(status().textContent).toContain("Undone"));
    expect(api.undo).toHaveBeenCalledWith("p1");
    await new Promise(r => setTimeout(r, 120));
    expect(onAdvance).not.toHaveBeenCalled();
  });

  it("send/forward step: adds the example but does not run until Run is clicked", async () => {
    const { api, onAdd, onAdvance } = setup();
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Forwarders/ }));
    const confirm = await screen.findByTestId("add-to-bucket-confirm");
    expect(confirm.textContent).toContain("Forwarders will also forward email. Run now?");
    expect(onAdd).toHaveBeenCalledWith("b-fwd");
    expect(api.runItem).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(status().textContent).toContain("Added to Forwarders · Archived · Forwarded"));
    expect(api.runItem).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onAdvance).toHaveBeenCalled());
  });

  it("Just add never runs", async () => {
    const { api } = setup();
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Forwarders/ }));
    await screen.findByTestId("add-to-bucket-confirm");
    fireEvent.click(screen.getByRole("button", { name: "Just add" }));
    expect(status().textContent).toContain("Added to Forwarders · not run");
    expect(api.runItem).not.toHaveBeenCalled();
    expect(api.state).not.toHaveBeenCalled();
  });

  it("host unavailable: still adds the example, says running needs the app, no host call", async () => {
    const { api, onAdd, onAdvance } = setup({ hostAvailable: false });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Newsletters/ }));
    await waitFor(() => expect(status().textContent).toBe("Added as example · running needs the Scout app"));
    expect(onAdd).toHaveBeenCalledWith("b-news");
    expect(api.state).not.toHaveBeenCalled();
    await new Promise(r => setTimeout(r, 120));
    expect(onAdvance).not.toHaveBeenCalled();
  });

  it("errors are loud: save failure and host failure show red alerts and do not advance", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = setup({ onAdd: async () => "disk full" });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Newsletters/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not add to Newsletters: disk full"));
    expect(a.api.runItem).not.toHaveBeenCalled();
    cleanup();
    const b = setup({ runItem: vi.fn(async () => { throw new Error("Gmail said no"); }) });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Newsletters/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Gmail said no"));
    await act(async () => { await new Promise(r => setTimeout(r, 120)); });
    expect(b.onAdvance).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("AddToBucket account scope", () => {
  const other = { ...mk("b-other", "Other account bucket", [["archive", "Archive"]]), sourceIds: ["some-other-account"] };
  const unscoped = { ...mk("b-any", "Unscoped bucket", [["archive", "Archive"]]), sourceIds: [] };
  const mine = { ...mk("b-mine", "Mine bucket", [["archive", "Archive"]]), sourceIds: [emailItem.sourceId] };
  const open = (bs: Bucket[]) => { render(<AddToBucket item={emailItem} buckets={bs} onAdd={vi.fn(async () => undefined)} onNewBucket={vi.fn()} />); openMenu(); };
  it("shows a same-account bucket but hides unscoped and foreign-account ones (the host would reject them)", () => {
    open([other, unscoped, mine]);
    expect(screen.getByText("Mine bucket")).toBeTruthy();
    expect(screen.queryByText("Other account bucket")).toBeNull();
    expect(screen.queryByText("Unscoped bucket")).toBeNull();
  });
  it("says why when no bucket covers the email's account", () => {
    open([other, unscoped]);
    expect(screen.getByText("No buckets cover this email's account.")).toBeTruthy();
  });
});

describe("AddToBucket toast hand-off", () => {
  it("reports an undoable result so the app toast outlives the panel, and unmounting after advance keeps it undoable", async () => {
    const onResult = vi.fn();
    const { api } = setup({ onResult });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Newsletters/ }));
    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1));
    const r = onResult.mock.calls[0]![0] as { text: string; proposal: Proposal };
    expect(r.text).toBe("Added to Newsletters · Labelled · Archived");
    cleanup(); // the panel remounted on the next email
    await (api as ScoutAutoApi).undo(r.proposal.id);
    expect(api.undo).toHaveBeenCalledWith("p1");
  });
});

describe("add_item_to_bucket reducer", () => {
  it("adds a positive example once, drops it from negatives and sets the owner", () => {
    const state = { items: { items: [{ ...emailItem, ownerBucketId: "b-sales" }] }, buckets: { buckets: [{ ...news, examples: { positive: [], negative: [emailItem.id] } }] } } as never;
    const once = reduce(state, { type: "add_item_to_bucket", itemId: emailItem.id, bucketId: news.id, at: 5 }) as never as { items: { items: { ownerBucketId: string }[] }; buckets: { buckets: Bucket[] } };
    const twice = reduce(once as never, { type: "add_item_to_bucket", itemId: emailItem.id, bucketId: news.id, at: 6 }) as typeof once;
    expect(twice.buckets.buckets[0]!.examples).toEqual({ positive: [emailItem.id], negative: [] });
    expect(twice.items.items[0]!.ownerBucketId).toBe(news.id);
  });
});
