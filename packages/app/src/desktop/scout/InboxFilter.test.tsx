// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InboxChip, InboxEmpty, InboxFilter, shouldCollapseInboxFilter, useInboxScope } from "./InboxFilter";
import { LC, PA, ScopedInbox, storeInbox } from "./inbox-test";
import { makeTestState } from "./overview/test-state";

const KEY = "freddai.scout.inboxFilter";
beforeEach(() => { localStorage.clear(); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
const state = makeTestState();
const radio = (name: string) => screen.getByRole("radio", { name });

/** Two "pages" reading the one shared selection. */
function Page({ label }: { label: string }) { const { selected } = useInboxScope(); return <p data-testid={`page-${label}`}>{selected}</p>; }

describe("the shared inbox filter", () => {
  it("is the same selection on every page and is persisted under freddai.scout.inboxFilter", () => {
    render(<ScopedInbox state={state}><Page label="feed" /><Page label="buckets" /></ScopedInbox>);
    expect(screen.getByTestId("page-feed").textContent).toBe("all");
    fireEvent.click(radio("PA - Board"));
    expect(screen.getByTestId("page-feed").textContent).toBe(PA);
    expect(screen.getByTestId("page-buckets").textContent).toBe(PA);
    expect(localStorage.getItem(KEY)).toBe(PA);
    fireEvent.click(radio("All inboxes"));
    expect(localStorage.getItem(KEY)).toBe("all");
  });

  it("restores the stored selection on a fresh mount", () => {
    storeInbox(LC);
    render(<ScopedInbox state={state}><Page label="feed" /></ScopedInbox>);
    expect(screen.getByTestId("page-feed").textContent).toBe(LC);
    expect(radio("luc@livecase.example").getAttribute("aria-checked")).toBe("true");
  });

  it("falls back to all, and rewrites the store, when the stored inbox no longer exists", () => {
    storeInbox("s-removed");
    render(<ScopedInbox state={state}><Page label="feed" /></ScopedInbox>);
    expect(screen.getByTestId("page-feed").textContent).toBe("all");
    expect(localStorage.getItem(KEY)).toBe("all");
  });

  it("falls back to all when the stored inbox is switched off", () => {
    storeInbox(PA);
    const off = { ...state, items: { ...state.items, sources: state.items.sources.map(s => (s.id === PA ? { ...s, paused: true } : s)) } };
    render(<ScopedInbox state={off}><Page label="feed" /></ScopedInbox>);
    expect(screen.getByTestId("page-feed").textContent).toBe("all");
    expect(localStorage.getItem(KEY)).toBe("all");
  });

  it("keeps a stored choice while the sources have not loaded yet", () => {
    storeInbox(PA);
    const none = { ...state, items: { ...state.items, sources: [] } };
    render(<ScopedInbox state={none}><Page label="feed" /></ScopedInbox>);
    expect(localStorage.getItem(KEY)).toBe(PA);
  });

  it("is a radio group named Inbox with a count per inbox when counts are given, and arrow keys move and select", async () => {
    render(<ScopedInbox state={state} bar={false}><InboxFilter counts={{ all: 3, [LC]: 2, [PA]: 1 }} /><Page label="feed" /></ScopedInbox>);
    const group = screen.getByRole("radiogroup", { name: "Inbox" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map(r => r.getAttribute("aria-label"))).toEqual(["All inboxes", "luc@livecase.example", "PA - Board"]);
    expect(radios.map(r => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(radios.map(r => r.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
    expect(radio("PA - Board").getAttribute("title")).toBe("PA - Board: 1 need you");
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(screen.getByTestId("page-feed").textContent).toBe(LC);
    fireEvent.keyDown(group, { key: "ArrowDown" });
    expect(screen.getByTestId("page-feed").textContent).toBe(PA);
    fireEvent.keyDown(group, { key: "ArrowRight" }); // wraps to All
    expect(screen.getByTestId("page-feed").textContent).toBe("all");
    fireEvent.keyDown(group, { key: "ArrowLeft" }); // wraps to the last
    expect(screen.getByTestId("page-feed").textContent).toBe(PA);
    fireEvent.keyDown(group, { key: "Home" });
    expect(screen.getByTestId("page-feed").textContent).toBe("all");
    fireEvent.keyDown(group, { key: "End" });
    expect(screen.getByTestId("page-feed").textContent).toBe(PA);
    await act(async () => { await new Promise(r => requestAnimationFrame(() => r(undefined))); });
    expect(document.activeElement).toBe(radio("PA - Board"));
  });

  it("collapses to one select named Inbox below the width breakpoint, and the select changes the shared selection", () => {
    let notify: ((entries: unknown[]) => void) | undefined;
    vi.stubGlobal("ResizeObserver", class { constructor(cb: (e: unknown[]) => void) { notify = cb; } observe() {} disconnect() {} unobserve() {} });
    render(<ScopedInbox state={state}><Page label="feed" /></ScopedInbox>);
    expect(screen.getByRole("radiogroup", { name: "Inbox" })).toBeTruthy();
    act(() => notify!([{ contentRect: { width: 320 } }]));
    expect(screen.queryByRole("radiogroup", { name: "Inbox" })).toBeNull();
    const select = screen.getByRole("combobox", { name: "Inbox" }) as HTMLSelectElement;
    expect([...select.options].map(o => o.textContent)).toEqual(["All inboxes", "luc@livecase.example", "PA - Board"]);
    fireEvent.change(select, { target: { value: PA } });
    expect(screen.getByTestId("page-feed").textContent).toBe(PA);
    expect(localStorage.getItem(KEY)).toBe(PA);
    act(() => notify!([{ contentRect: { width: 1200 } }]));
    expect(screen.getByRole("radiogroup", { name: "Inbox" })).toBeTruthy();
  });

  it("collapses when many inboxes would not fit, and not when they do", () => {
    const names = Array.from({ length: 5 }, (_, n) => ({ name: `inbox-number-${n}@example.com` }));
    expect(shouldCollapseInboxFilter(0, names)).toBe(false); // not measured yet
    expect(shouldCollapseInboxFilter(500, [{ name: "a" }, { name: "b" }])).toBe(true);
    expect(shouldCollapseInboxFilter(900, [{ name: "a" }, { name: "b" }])).toBe(false);
    expect(shouldCollapseInboxFilter(900, names)).toBe(true);
    expect(shouldCollapseInboxFilter(1600, names)).toBe(false);
  });

  it("renders nothing with a single inbox", () => {
    const one = { ...state, items: { ...state.items, sources: state.items.sources.filter(s => s.id !== PA) } };
    render(<ScopedInbox state={one}>{null}</ScopedInbox>);
    expect(screen.queryByTestId("inbox-filter")).toBeNull();
  });
});

describe("inbox chips", () => {
  const Row = () => <div><InboxChip sourceId={LC} /><InboxChip account="PA@school.example" /><InboxChip sourceId={undefined} /></div>;

  it("name the row's inbox under All inboxes (by source id or by address)", () => {
    render(<ScopedInbox state={state} bar={false}><Row /></ScopedInbox>);
    expect(screen.getAllByTestId("inbox-chip").map(c => c.textContent)).toEqual(["luc@livecase.example", "PA - Board"]);
  });

  it("are omitted once a specific inbox is selected", () => {
    storeInbox(LC);
    render(<ScopedInbox state={state} bar={false}><Row /></ScopedInbox>);
    expect(screen.queryByTestId("inbox-chip")).toBeNull();
  });

  it("are omitted with one inbox (nothing to tell apart) and outside the pane", () => {
    const one = { ...state, items: { ...state.items, sources: state.items.sources.filter(s => s.id !== PA) } };
    const { unmount } = render(<ScopedInbox state={one} bar={false}><Row /></ScopedInbox>);
    expect(screen.queryByTestId("inbox-chip")).toBeNull();
    unmount();
    render(<Row />);
    expect(screen.queryByTestId("inbox-chip")).toBeNull();
  });
});

describe("InboxEmpty", () => {
  it("under a picked inbox says why and offers Show all inboxes", () => {
    storeInbox(PA);
    render(<ScopedInbox state={state} bar={false}><InboxEmpty what="feed entries"><p>generic</p></InboxEmpty><Page label="p" /></ScopedInbox>);
    expect(screen.getByRole("status").textContent).toContain("No feed entries from PA - Board yet.");
    expect(screen.queryByText("generic")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all inboxes" }));
    expect(screen.getByTestId("page-p").textContent).toBe("all");
    expect(screen.getByText("generic")).toBeTruthy();
  });
});
