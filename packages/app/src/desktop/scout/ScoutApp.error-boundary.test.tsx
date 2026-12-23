import { cleanup, fireEvent, render as rtlRender, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "./overview/test-state";
import { TitlebarHost } from "./overview/test-menu";
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TitlebarHost });

const ctl = vi.hoisted(() => ({ explode: true, report: vi.fn() }));
vi.mock("../ui-error", () => ({ reportUiError: ctl.report, safeStringify: String }));
vi.mock("@tauri-apps/api/core", async importOriginal => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), isTauri: () => false }));
vi.mock("../scout-inbox/SourcesPane", () => ({ SourcesPane: () => null }));
vi.mock("./mail/MailThread", () => ({ MailThread: () => <div /> }));
vi.mock("./item/ItemThreadPanel", () => ({
  ItemThreadPanel: (p: { item: { id: string; title: string }; onNavigate: (id: string) => void }) => {
    if (ctl.explode) throw new Error("panel render exploded");
    return <div data-testid="real-panel">panel {p.item.title}<button type="button" onClick={() => p.onNavigate("no-such-item")}>go missing</button></div>;
  },
}));
import { ScoutApp } from "./ScoutApp";

beforeEach(() => {
  localStorage.clear(); ctl.explode = true; ctl.report.mockReset();
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); cleanup(); });

describe("ScoutApp error containment", () => {
  it("a throw while rendering the opened email shows an alert in place of the panel and leaves Scout usable", () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    const rows = screen.getAllByTestId(/^item-/);
    fireEvent.click(rows[0]!);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("This email could not be opened");
    expect(alert.textContent).toContain("panel render exploded");
    expect(ctl.report).toHaveBeenCalledWith("scout.item_panel", expect.objectContaining({ message: "panel render exploded" }), expect.objectContaining({ itemId: expect.any(String), hasProposal: false }));
    expect(screen.getAllByTestId(/^item-/).length).toBeGreaterThan(0); // the rest of Scout is still in the document
    fireEvent.click(screen.getByRole("button", { name: "Back to Scout" }));
    expect(screen.queryByRole("alert")).toBeNull();
    ctl.explode = false;
    fireEvent.click(screen.getAllByTestId(/^item-/)[0]!); // the list works again and the panel opens
    expect(screen.getByTestId("real-panel")).toBeTruthy();
  });

  it("an open item that is not in Scout's data says so and is logged once", () => {
    ctl.explode = false;
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    fireEvent.click(screen.getAllByTestId(/^item-/)[0]!);
    fireEvent.click(screen.getByRole("button", { name: "go missing" }));
    expect(screen.getByText("This item is no longer in Scout")).toBeTruthy();
    expect(ctl.report).toHaveBeenCalledWith("scout.panel.missing_item", expect.any(Error), { itemId: "no-such-item" });
    expect(ctl.report).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Back to Scout" }));
    expect(screen.queryByText("This item is no longer in Scout")).toBeNull();
  });

  it("dismissSignal closes the open item", () => {
    ctl.explode = false;
    const state = makeTestState();
    const view = render(<ScoutApp state={state} now={TEST_NOW} dismissSignal={0} />);
    fireEvent.click(screen.getAllByTestId(/^item-/)[0]!);
    expect(screen.getByTestId("real-panel")).toBeTruthy();
    view.rerender(<ScoutApp state={state} now={TEST_NOW} dismissSignal={1} />);
    expect(screen.queryByTestId("real-panel")).toBeNull();
  });
});
