import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InflowInbox } from "./InflowInbox";
import { flatAllView } from "./test-view";
import { archivedErrorText, type ArchivedPage, type ArchivedRow } from "./archived";
import { NOW, testCheck, testState } from "./test-state";
import type { Item, ScoutState } from "../types";

afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

const row = (id: string, over: Partial<ArchivedRow> = {}): ArchivedRow => ({ messageId: id, threadId: `t-${id}`, account: "you@livecase.example", from: `Old Sender ${id} <o${id}@x.example>`, subject: `Old subject ${id}`, snippet: `Old snippet ${id}`, date: NOW - 90 * 86_400_000, ...over });
const mail = (id: string): Item => ({
  id, sourceId: "s-gmail-lc", type: "email", title: `Subject ${id}`, workspaceId: "w-lc", status: "new", lane: "focus",
  receivedAt: NOW - 3_600_000, followThrough: false, pinned: false, data: { kind: "notification", app: "x" }, from: { name: `Sender ${id}`, email: `${id}@x.example` }, preview: `Preview of ${id}`,
});
const state: ScoutState = { ...testState, items: { ...testState.items, items: [...testState.items.items, mail("u1")] } };
const page = (ids: string[], next?: string): ArchivedPage => ({ rows: ids.map(i => row(i)), nextPageToken: next });

type Mock = ReturnType<typeof vi.fn<(...a: any[]) => any>>;
function setup(list: Mock, over: Partial<Parameters<typeof InflowInbox>[0]> = {}) {
  const p = { onOpenItem: vi.fn(), onDecision: vi.fn(), onFinish: vi.fn(), onCreateBucket: vi.fn<(...a: any[]) => void>(), onAddArchived: vi.fn<(...a: any[]) => Promise<string | undefined>>(async () => undefined), onMoveItem: vi.fn<(...a: any[]) => Promise<string | undefined>>(async () => undefined) };
  render(<InflowInbox state={state} now={NOW} check={testCheck} listArchived={list as never} {...p} {...over} />);
  flatAllView();
  return p;
}
const showBtn = () => screen.getByRole("button", { name: /archived mail/ });
const open = async (list: Mock, over = {}) => { const p = setup(list, over); fireEvent.click(showBtn()); await screen.findByTestId("archived-section"); return p; };

describe("Inflow archived mail", () => {
  it("offers Show archived mail, or a search label when the search box has text, and fetches page 1 with the query", async () => {
    const list = vi.fn<(q?: any) => Promise<ArchivedPage>>(async () => page(["a1", "a2"]));
    setup(list);
    expect(showBtn().textContent).toBe("Show archived mail");
    fireEvent.change(screen.getByLabelText("Search mail"), { target: { value: "invoice" } });
    expect(showBtn().textContent).toBe("Search archived mail for “invoice”");
    fireEvent.click(showBtn());
    await screen.findByTestId("archived-row-a1");
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0][0]).toMatchObject({ query: "invoice", pageToken: undefined });
    expect(list.mock.calls[0][0].accounts).toEqual(["you@livecase.example", "you@pa.example"]);
  });

  it("renders rows with an Archived badge and no open: clicking toggles selection only", async () => {
    const list = vi.fn<(q?: any) => Promise<ArchivedPage>>(async () => page(["a1"]));
    const p = await open(list);
    const r = within(screen.getByTestId("archived-row-a1"));
    expect(r.getByTestId("archived-badge").textContent).toBe("Archived");
    expect(r.getByText("Old Sender a1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("archived-row-a1"));
    expect(p.onOpenItem).not.toHaveBeenCalled();
    expect(screen.getByTestId("archived-row-a1").getAttribute("data-selected")).toBe("true");
    fireEvent.click(r.getByRole("button", { name: /Old subject a1/ }));
    expect(screen.getByTestId("archived-row-a1").getAttribute("data-selected")).toBeNull();
    expect(p.onOpenItem).not.toHaveBeenCalled();
  });

  it("loads more with the page token, dedupes, and hides the section", async () => {
    const list = vi.fn<(q: { pageToken?: string }) => Promise<ArchivedPage>>(async q => (q.pageToken ? page(["a2", "a3"]) : page(["a1", "a2"], "tok")));
    await open(list);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByTestId("archived-row-a3");
    expect(list.mock.calls[1][0].pageToken).toBe("tok");
    expect(screen.getAllByTestId(/^archived-row-/)).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide archived" }));
    expect(screen.queryByTestId("archived-section")).toBeNull();
    expect(showBtn()).toBeTruthy();
  });

  it("shows the empty state", async () => {
    await open(vi.fn<(q?: any) => Promise<ArchivedPage>>(async () => page([])));
    expect((await screen.findByTestId("archived-empty")).textContent).toBe("No archived mail matches.");
  });

  it("shows the host's reason with Retry, and a clear message for an old host", async () => {
    const list = vi.fn<(q?: any) => Promise<ArchivedPage>>().mockRejectedValueOnce("Gmail 403: insufficient scope").mockResolvedValueOnce(page(["a1"]));
    setup(list);
    fireEvent.click(showBtn());
    expect((await screen.findByTestId("archived-error")).textContent).toContain("Gmail 403: insufficient scope");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByTestId("archived-row-a1");
    expect(screen.queryByTestId("archived-error")).toBeNull();
    expect(archivedErrorText("Unknown host command: scout_list_archived")).toBe("Restart Scout to enable archive search.");
    cleanup();
    setup(vi.fn(async () => { throw new Error("Unknown host command: scout_list_archived"); }));
    fireEvent.click(showBtn());
    expect((await screen.findByTestId("archived-error")).textContent).toContain("Restart Scout to enable archive search.");
  });

  it("refetches, debounced by 400ms, when the search text changes while shown", async () => {
    const list = vi.fn<(q?: any) => Promise<ArchivedPage>>(async () => page(["a1"]));
    await open(list);
    vi.useFakeTimers();
    const box = screen.getByLabelText("Search mail");
    fireEvent.change(box, { target: { value: "re" } });
    fireEvent.change(box, { target: { value: "receipt" } });
    await vi.advanceTimersByTimeAsync(399);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1][0].query).toBe("receipt");
  });

  it("create bucket with a mixed selection passes inbox items and archived snapshots separately", async () => {
    const list = vi.fn<(q?: any) => Promise<ArchivedPage>>(async () => page(["a1"]));
    const p = await open(list);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Subject u1" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Select archived: Old subject a1/ }));
    const pill = within(screen.getByTestId("inbox-pill"));
    expect(pill.getByText("2 selected")).toBeTruthy();
    fireEvent.click(pill.getByRole("button", { name: "Create bucket from these" }));
    const [items, archived] = p.onCreateBucket.mock.calls[0]!;
    expect(items.map((i: { id: string }) => i.id)).toEqual(["u1"]);
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({ messageId: "a1", threadId: "t-a1", account: "you@livecase.example", subject: "Old subject a1" });
    expect(typeof archived[0].addedAt).toBe("number");
  });

  it("assign to bucket sends archived rows to onAddArchived and inbox rows to onMoveItem", async () => {
    const list = vi.fn<(q?: any) => Promise<ArchivedPage>>(async () => page(["a1"]));
    const p = await open(list);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Subject u1" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Select archived: Old subject a1/ }));
    fireEvent.click(screen.getByRole("button", { name: "Assign to bucket" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Assign to bucket" })).getByRole("button", { name: /Bug reports/ }));
    await waitFor(() => expect(p.onAddArchived).toHaveBeenCalledTimes(1));
    expect(p.onAddArchived.mock.calls[0]![0]).toBe("b-bug");
    expect(p.onAddArchived.mock.calls[0]![1].map((a: { messageId: string }) => a.messageId)).toEqual(["a1"]);
    await waitFor(() => expect(p.onMoveItem).toHaveBeenCalledTimes(1));
    expect(p.onMoveItem.mock.calls[0]![0]).toBe("u1");
  });

  it("archived-only selection: Approve count excludes archived rows and run nothing", async () => {
    const list = vi.fn<(q?: any) => Promise<ArchivedPage>>(async () => page(["a1", "a2"]));
    const p = await open(list);
    fireEvent.click(screen.getByRole("checkbox", { name: /Select archived: Old subject a1/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Select archived: Old subject a2/ }));
    const pill = within(screen.getByTestId("inbox-pill"));
    expect(pill.getByText("2 selected")).toBeTruthy();
    expect(pill.getByRole("button", { name: /Approve \(0\)/ }).hasAttribute("disabled")).toBe(true);
    expect(pill.queryByRole("button", { name: /Skip/ })).toBeNull();
    expect(pill.queryByRole("button", { name: /Remove from bucket/ })).toBeNull();
    expect(p.onDecision).not.toHaveBeenCalled();
    expect(p.onMoveItem).not.toHaveBeenCalled();
  });
});
