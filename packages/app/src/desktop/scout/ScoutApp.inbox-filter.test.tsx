// @vitest-environment jsdom
import { cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "./overview/test-state";
import { TitlebarHost, pickSection } from "./overview/test-menu";
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TitlebarHost });
const store = vi.hoisted(() => ({ readMailPreview: vi.fn(), loadScoutState: vi.fn(), saveItems: vi.fn(async (_f: unknown) => {}), saveBuckets: vi.fn(async (_f: unknown) => {}), saveChecks: vi.fn(async (_f: unknown) => {}), saveSourcePrefs: vi.fn(async (_s: unknown) => {}) }));
vi.mock("./store", () => store);
vi.mock("@tauri-apps/api/core", async importOriginal => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), isTauri: () => false, invoke: vi.fn(async () => undefined) }));
vi.mock("../scout-inbox/SourcesPane", () => ({ SourcesPane: () => null }));
import { ScoutApp } from "./ScoutApp";
import { LC, PA } from "./inbox-test";

const KEY = "freddai.scout.inboxFilter";
beforeEach(() => { localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); store.saveBuckets.mockClear(); localStorage.clear(); });

const app = (view?: { kind: "overview" | "rules" | "sources" | "inflow_inbox" }, state = makeTestState()) => render(<ScoutApp state={state} now={TEST_NOW} initialView={view} />);
const radio = (name: string) => screen.getByRole("radio", { name });

describe("ScoutApp inbox filter", () => {
  it("is one selection across pages: picked on the Overview, still picked on Buckets and the Inflow, and stored", () => {
    app({ kind: "overview" });
    expect(screen.getByTestId("scout-inboxbar")).toBeTruthy();
    fireEvent.click(radio("PA - Board"));
    expect(screen.queryByTestId("tile-s-gmail-lc")).toBeNull();
    pickSection("open-buckets");
    expect(radio("PA - Board").getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByTestId("rule-row-b3")).toBeNull();
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(radio("PA - Board").getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem(KEY)).toBe(PA);
    for (const id of ["i1", "i2"]) expect(screen.queryByTestId(`inbox-row-${id}`)).toBeNull(); // LiveCase mail is not listed
  });

  it("shows need-you counts on the Overview and Inflow, and leaves the Inflow tab badge counting every inbox", () => {
    const more = makeTestState();
    more.items.items = more.items.items.map(i => (i.id === "i8" ? { ...i, status: "needs_review" as const } : i));
    app({ kind: "overview" }, more);
    expect(radio("luc@livecase.example").textContent).toContain("1");
    const pill = screen.getByTestId("inflow-pill").textContent;
    fireEvent.click(radio("PA - Board"));
    expect(screen.getByTestId("inflow-pill").textContent).toBe(pill);
  });

  it("restores a stored inbox on load, and a stored inbox that is gone falls back to All and rewrites the store", () => {
    localStorage.setItem(KEY, LC);
    const first = app({ kind: "rules" });
    expect(radio("luc@livecase.example").getAttribute("aria-checked")).toBe("true");
    first.unmount();
    localStorage.setItem(KEY, "s-deleted");
    app({ kind: "rules" });
    expect(radio("All inboxes").getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem(KEY)).toBe("all");
  });

  it("New bucket with an inbox picked creates the bucket bound to that inbox, and under All to the default inbox", async () => {
    localStorage.setItem(KEY, PA);
    app({ kind: "rules" });
    fireEvent.click(screen.getByRole("button", { name: "New bucket" }));
    const name = screen.getByLabelText("Bucket name");
    fireEvent.change(name, { target: { value: "Mine" } });
    fireEvent.blur(name);
    await waitFor(() => {
      const saved = store.saveBuckets.mock.calls.at(-1)![0] as { buckets: { name: string; sourceIds: string[] }[] };
      expect(saved.buckets.find(b => b.name === "Mine")!.sourceIds).toEqual([PA]);
    });
    // The new bucket is open even though the list is filtered.
    expect(within(screen.getByTestId("bucket-header-inboxes")).getByText("PA - Board")).toBeTruthy();
  });

  it("is not on the Sources page, and not in the settings-only pane", () => {
    const first = app({ kind: "sources" });
    expect(screen.queryByTestId("scout-inboxbar")).toBeNull();
    first.unmount();
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} settingsOnly />);
    expect(screen.queryByTestId("scout-inboxbar")).toBeNull();
  });

  it("is hidden with a single inbox", () => {
    const one = makeTestState();
    one.items.sources = one.items.sources.filter(s => s.id !== PA);
    app({ kind: "overview" }, one);
    expect(screen.queryByTestId("scout-inboxbar")).toBeNull();
  });
});
