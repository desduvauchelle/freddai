import { cleanup, render as rtlRender, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Overview } from "./Overview";
import { makeTestState, TEST_NOW } from "./test-state";
import { TitlebarHost } from "./test-menu";
import type { Item, Source } from "../types";

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TitlebarHost });
afterEach(cleanup);

const DAY = 24 * 60 * 60_000;
function stateWith(source: Partial<Source>, items: Item[] = []) {
  const s = makeTestState();
  s.items.items = items;
  s.items.sources = s.items.sources.map(x => (x.id === "s-gmail-lc" ? { ...x, ...source } : x));
  return s;
}
const mail = (over: Partial<Item> = {}): Item => ({
  id: "m1", sourceId: "s-gmail-lc", type: "email", title: "Fetched mail", status: "new", receivedAt: TEST_NOW - 5 * 60_000, workspaceId: "lc", lane: "focus", followThrough: false, pinned: false,
  data: { kind: "email", account: "luc@livecase.example", thread: [] }, ...over,
});
const tile = () => screen.getByTestId("tile-s-gmail-lc");

describe("Overview inbox card sync health", () => {
  it("never says All clear for an inbox whose last sync failed: it shows the error", () => {
    render(<Overview state={stateWith({ syncState: "error", lastSyncedAt: TEST_NOW - 14 * DAY, lastError: "no workspace to file new mail under", lastErrorAt: TEST_NOW - 120_000 })} now={TEST_NOW} onOpenItem={() => {}} onOpenInflow={() => {}} onSeeWrapUp={() => {}} />);
    expect(within(tile()).getByTestId("tile-summary").textContent).toMatch(new RegExp("Sync failed"));
    expect(within(tile()).getByTestId("tile-sync-failed").textContent).toMatch(new RegExp("no workspace to file new mail under"));
    expect(within(tile()).queryByTestId("tile-clear")).toBeNull();
    expect(within(tile()).getByTestId("tile-meta").textContent).toMatch(/Synced 14 d ago · Sync failed 2 min ago/);
  });
  it("an error that already ends in a full stop does not produce a double full stop", () => {
    render(<Overview state={stateWith({ syncState: "error", lastSyncedAt: TEST_NOW - 14 * DAY, lastError: "Gmail returned 401: the sign-in expired. Reconnect this account.", lastErrorAt: TEST_NOW - 120_000 })} now={TEST_NOW} onOpenItem={() => {}} onOpenInflow={() => {}} onSeeWrapUp={() => {}} />);
    const t = within(tile()).getByTestId("tile-sync-failed").textContent!;
    expect(t).toBe("Mail is not syncing: Gmail returned 401: the sign-in expired. Reconnect this account. This inbox is not up to date.");
  });
  it("never says All clear for an inbox last synced long ago", () => {
    render(<Overview state={stateWith({ lastSyncedAt: TEST_NOW - 3 * DAY })} now={TEST_NOW} onOpenItem={() => {}} onOpenInflow={() => {}} onSeeWrapUp={() => {}} />);
    expect(within(tile()).getByTestId("tile-summary").textContent).toMatch(new RegExp("Out of date"));
    expect(within(tile()).getByTestId("tile-sync-stale").textContent).toMatch(new RegExp("out of date"));
    expect(within(tile()).queryByTestId("tile-clear")).toBeNull();
  });
  it("says All clear only for a fresh, successful sync", () => {
    render(<Overview state={stateWith({ lastSyncedAt: TEST_NOW - 60_000 })} now={TEST_NOW} onOpenItem={() => {}} onOpenInflow={() => {}} onSeeWrapUp={() => {}} />);
    expect(within(tile()).getByTestId("tile-clear")).toBeTruthy();
  });
  it("lists fetched mail no bucket owns as Unsorted, with an unsorted count, instead of All clear", () => {
    render(<Overview state={stateWith({ lastSyncedAt: TEST_NOW - 60_000 }, [mail()])} now={TEST_NOW} onOpenItem={() => {}} onOpenInflow={() => {}} onSeeWrapUp={() => {}} />);
    expect(within(tile()).getByTestId("tile-summary").textContent).toMatch(new RegExp("1 unsorted"));
    expect(within(tile()).getByLabelText("Unsorted in Gmail · LiveCase").textContent).toMatch(new RegExp("Fetched mail"));
    expect(within(tile()).queryByTestId("tile-clear")).toBeNull();
  });
});
