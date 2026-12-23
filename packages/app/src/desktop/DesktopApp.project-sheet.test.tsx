import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";

const invokeMock = vi.hoisted(() => vi.fn());
const toastWarning = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
vi.mock("@freddai/ui/components/sonner", async (orig) => {
  const mod = await orig<typeof import("@freddai/ui/components/sonner")>();
  return { ...mod, toast: Object.assign(mod.toast, { warning: toastWarning }) };
});

const alpha = { id: "Alpha", name: "Alpha project", path: "/fixture/Alpha", color: "#888", policy: "inherit", account: null, last: null };
let saveResult: () => Promise<unknown>;
beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  toastWarning.mockReset();
  saveResult = async () => alpha;
  invokeMock.mockImplementation(async (command: string) => {
    if (command === "snapshot_since") return { ...empty, full: true, revision: 1, accounts: [{ id: "unit-agent", name: "Unit agent", provider: "claude", color: "#777" }], projects: [alpha],
      sessions: [{ id: "t1", title: "Thread one", project: "Alpha", account: "", status: "done", updated: 100, messages: [], pending: null, error: null }] };
    if (command === "updater_state") return { state: "idle" };
    if (command === "save_project") return saveResult();
    return null;
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });


async function openSheetFromDashboard() {
  render(<DesktopApp />);
  const cardMenu = (await screen.findAllByRole("button", { name: "More actions for Alpha project" })).at(-1)!;
  cardMenu.focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.click(await screen.findByRole("menuitem", { name: /Project settings/ }));
  return { cardMenu, sheet: await screen.findByTestId("project-sheet") };
}
const savePayloads = () => invokeMock.mock.calls.filter(([c]) => c === "save_project").map(([, a]) => a.project);
const section = (id: string) => document.querySelector<HTMLDetailsElement>(`details[data-section="${id}"]`)!;

it("opens project settings from the dashboard in a sheet with collapsible sections, and closes back to the dashboard", async () => {
  const { sheet, cardMenu } = await openSheetFromDashboard();
  expect(sheet.getAttribute("aria-label")).toBe("Project settings");
  expect(cardMenu.isConnected).toBe(true); // dashboard stays mounted under the sheet
  expect(screen.getByLabelText("Project name")).toBeTruthy();
  expect(section("ship").open).toBe(false);
  expect(section("agent").open).toBe(true);
  expect(section("ship").textContent).toContain("Default");
  await userEvent.click(section("ship").querySelector("summary")!);
  expect(section("ship").open).toBe(true);
  expect(screen.getByLabelText("Commit & push prompt")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Close project settings" }));
  await waitFor(() => expect(screen.queryByTestId("project-sheet")).toBeNull());
  expect(cardMenu.isConnected).toBe(true);
});

it("closes the dashboard project sheet with Escape", async () => {
  const { cardMenu } = await openSheetFromDashboard();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByTestId("project-sheet")).toBeNull());
  expect(cardMenu.isConnected).toBe(true);
});

it("saving from the dashboard sheet closes it and stays on the dashboard", async () => {
  const { cardMenu } = await openSheetFromDashboard();
  fireEvent.submit(screen.getByLabelText("Local folder").closest("form")!);
  await waitFor(() => expect(savePayloads()).toHaveLength(1));
  await waitFor(() => expect(screen.queryByTestId("project-sheet")).toBeNull());
  expect(cardMenu.isConnected).toBe(true);
});

it("opens the Dev server section when saving it fails with a field error", async () => {
  await openSheetFromDashboard();
  expect(section("dev-server").open).toBe(false);
  saveResult = async () => { throw new Error("invalid dev_server.command: must not be empty"); };
  await userEvent.click(section("dev-server").querySelector("summary")!);
  await userEvent.click(section("dev-server").querySelector("summary")!); // collapse again
  expect(section("dev-server").open).toBe(false);
  fireEvent.submit(screen.getByLabelText("Local folder").closest("form")!);
  await waitFor(() => expect(section("dev-server").open).toBe(true));
});
