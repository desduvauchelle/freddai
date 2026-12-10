import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty, type Database } from "./types";
import { DesktopApp } from "./DesktopApp";

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
vi.mock("./use-app-update", () => ({ useAppUpdate: () => ({ state: { state: "idle" } }) }));
// The discovery engine needs the real host; it renders nothing here.
vi.mock("./scout-inbox/SourcesPane", () => ({ SourcesPane: () => null }));

const base: Database = {
  ...empty,
  accounts: [{ id: "cl", name: "Claude", provider: "claude", color: "#777" }],
  projects: [
    { id: "p", name: "Unit project", path: "/unit", color: "#777", policy: "inherit", account: null, last: "cl" },
    { id: "mc", name: "Master Chief", path: "/mc", color: "#777", policy: "inherit", account: null, last: null, kind: "commander" },
  ] as Database["projects"],
  sessions: [],
};
const chiefState = { project: { id: "mc", name: "Master Chief", path: "/mc", objective: null, account: null, model: null }, thread_id: null, status: "idle" };

/** Per-command overrides of the host's answers; a function that throws or an Error value makes the command reject. */
let hostAnswers: Record<string, unknown> = {};
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic');
  hostAnswers = {};
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command in hostAnswers) { const a = hostAnswers[command]; if (a instanceof Error) throw a; return a; }
    if (command === "snapshot_since") return { ...base, revision: 1, hostId: "unit-host", full: true };
    if (command === "commander_state") return chiefState;
    if (command === "commander_proposals") return [];
    if (command === "updater_state") return { state: "idle" };
    if (command === "scout_file_read") return { exists: false };
    if (command === "scout_auto_state") return { buckets: [] };
    if (command === "scout_auto_proposals") return { proposals: [] };
    if (command === "scout_notes_passes") return { passes: [] };
    if (command === "scout_feed_list") return { entries: [] };
    if (command === "scout_notes_list") return { notes: [] };
    if (command === "notifications_settings") return null;
    return null;
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const openScout = async () => { fireEvent.click(await screen.findByRole("button", { name: "Open Scout" })); return screen.findByRole("region", { name: "Scout pane" }); };
const sectionMenu = (pane: HTMLElement) => { const trigger = within(pane).getByTestId("more-actions"); trigger.focus(); fireEvent.keyDown(trigger, { key: "Enter" }); };

it("the header Scout button (always shown, next to the home icon) opens the pane", async () => {
  render(<DesktopApp />);
  const header = await screen.findByRole("button", { name: "Scout" });
  expect(header.classList.contains("titlebar-scout-button")).toBe(true);
  fireEvent.click(header);
  expect(await screen.findByRole("region", { name: "Scout pane" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Scout" }).getAttribute("aria-current")).toBe("page");
});

it("the sidebar Scout button shows the pane, and Dashboard and Master Chief leave it", async () => {
  render(<DesktopApp />);
  const button = await screen.findByRole("button", { name: "Open Scout" });
  expect(button.getAttribute("aria-current")).toBeNull();
  const pane = await openScout();
  expect(await within(pane).findByTestId("scout-app")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Scout" }).getAttribute("aria-current")).toBe("page");
  expect(screen.queryByRole("region", { name: "Home" })).toBeNull();

  fireEvent.click(screen.getAllByRole("button", { name: "Dashboard" })[0]);
  expect(screen.queryByRole("region", { name: "Scout pane" })).toBeNull();
  expect(screen.getByRole("region", { name: "Home" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Scout" }).getAttribute("aria-current")).toBeNull();

  await openScout();
  fireEvent.click((await screen.findAllByRole("button", { name: "Open Master Chief" }))[0]!);
  expect(screen.queryByRole("region", { name: "Scout pane" })).toBeNull();
  expect(screen.getByRole("button", { name: "Open Scout" }).getAttribute("aria-current")).toBeNull();
});

it("keeps the one Scout instance alive while another page shows and when coming back", async () => {
  render(<DesktopApp />);
  const pane = await openScout();
  const app = await within(pane).findByTestId("scout-app");
  fireEvent.click(screen.getAllByRole("button", { name: "Dashboard" })[0]);
  expect(app.isConnected).toBe(true); // parked, still running (sync and notifications continue)
  const again = await openScout();
  expect(await within(again).findByTestId("scout-app")).toBe(app);
  expect(bridge.invoke.mock.calls.filter(c => c[0] === "scout_file_read" && (c[1] as { name: string }).name === "scout-inbox.json")).toHaveLength(1);
});

it("the Buckets, Sources and Activity sections are reachable from the pane's menu", async () => {
  render(<DesktopApp />);
  const pane = await openScout();
  await waitFor(() => { sectionMenu(pane); expect(screen.queryByTestId("open-buckets")).toBeTruthy(); });
  expect(screen.getByTestId("open-sources")).toBeTruthy();
  expect(screen.getByTestId("open-activity")).toBeTruthy();
  fireEvent.click(screen.getByTestId("open-activity"));
  await waitFor(() => { sectionMenu(pane); expect(screen.getByTestId("open-activity").getAttribute("aria-current")).toBe("page"); });
  fireEvent.click(screen.getByTestId("open-buckets"));
  await waitFor(() => { sectionMenu(pane); expect(screen.getByTestId("open-buckets").getAttribute("aria-current")).toBe("page"); });
});

it("a rejected host command is shown in the pane, never replaced by fixture data", async () => {
  hostAnswers.scout_file_read = new Error("host exploded: scout_file_read is not available");
  render(<DesktopApp />);
  const pane = await openScout();
  await waitFor(() => expect(within(pane).getAllByRole("alert").map(a => a.textContent).join("\n")).toContain("Could not load Scout data"));
  expect(within(pane).getAllByRole("alert").map(a => a.textContent).join("\n")).toContain("host exploded");
  expect(within(pane).queryByText(/Sample data/)).toBeNull();
});

it("Settings has a Scout group with Sources and Scout model", async () => {
  render(<DesktopApp />);
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  const nav = await screen.findByRole("navigation", { name: "Settings sections" });
  const group = within(nav).getByRole("group", { name: "Scout" });
  fireEvent.click(within(group).getByRole("button", { name: "Sources" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Sources" })).toBeTruthy();
  expect(await screen.findAllByTestId("scout-app")).not.toHaveLength(0);
  fireEvent.click(within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("button", { name: "Scout model" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Scout model" })).toBeTruthy();
});
