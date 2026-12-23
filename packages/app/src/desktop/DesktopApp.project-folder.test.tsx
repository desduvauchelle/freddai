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

async function openSettings() {
  render(<DesktopApp />);
  const more = (await screen.findAllByRole("button", { name: "More actions for Alpha project" })).at(-1)!;
  more.focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.click(await screen.findByRole("menuitem", { name: /Project settings/ }));
  return (await screen.findByLabelText("Local folder")) as HTMLInputElement;
}
const savePayloads = () => invokeMock.mock.calls.filter(([c]) => c === "save_project").map(([, a]) => a.project);

it("lets an existing project's folder be typed, announces the move, and saves the new path", async () => {
  const input = await openSettings();
  expect(input.readOnly).toBe(false);
  expect(screen.getByText("Pick a folder you already moved, or type a new path to move this one. Threads come along.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Choose folder" })).toBeTruthy();
  fireEvent.change(input, { target: { value: "/fixture/Beta" } });
  expect(screen.getByText("Saving will move this project to the new folder. Stop running threads first.")).toBeTruthy();
  fireEvent.submit(screen.getByLabelText("Local folder").closest("form")!);
  await waitFor(() => expect(savePayloads()).toHaveLength(1));
  expect(savePayloads()[0]).toMatchObject({ id: "Alpha", path: "/fixture/Beta", move_from: alpha.path });
});

it("sends no move_from when the folder is not changed", async () => {
  await openSettings();
  fireEvent.submit(screen.getByLabelText("Local folder").closest("form")!);
  await waitFor(() => expect(savePayloads()).toHaveLength(1));
  expect(savePayloads()[0]).not.toHaveProperty("move_from");
  expect(savePayloads()[0].path).toBe(alpha.path);
});

it("shows the backend error verbatim and keeps the dialog open with the typed path", async () => {
  saveResult = async () => { throw "Cannot move a project while a thread is running."; };
  const input = await openSettings();
  fireEvent.change(input, { target: { value: "/fixture/Beta" } });
  fireEvent.submit(screen.getByLabelText("Local folder").closest("form")!);
  const alerts = await screen.findAllByText("Cannot move a project while a thread is running.");
  expect(alerts.length).toBeGreaterThan(0);
  expect((screen.getByLabelText("Local folder") as HTMLInputElement).value).toBe("/fixture/Beta");
});

it("surfaces move_warnings and never sends them back on a later save", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  saveResult = async () => ({ ...alpha, path: "/fixture/Beta", move_warnings: ["Could not update the memory index."] });
  const input = await openSettings();
  fireEvent.change(input, { target: { value: "/fixture/Beta" } });
  fireEvent.submit(screen.getByLabelText("Local folder").closest("form")!);
  await waitFor(() => expect(toastWarning).toHaveBeenCalledWith(expect.stringContaining("Project folder updated, with warnings: Could not update the memory index."), expect.anything()));
  expect(warn).toHaveBeenCalledWith("[project-move]", ["Could not update the memory index."]);
  warn.mockRestore();
});

it("keeps the folder read-only for a new project", async () => {
  invokeMock.mockImplementation(async (command: string) => command === "snapshot_since" ? { ...empty, full: true, revision: 1, projects: [], sessions: [] } : command === "updater_state" ? { state: "idle" } : null);
  render(<DesktopApp />);
  // Home's View options menu is where a project is added from the main window.
  (await screen.findByRole("button", { name: "View options" })).focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.click(await screen.findByRole("menuitem", { name: /Add project/ }));
  const input = (await screen.findByLabelText("Local folder")) as HTMLInputElement;
  expect(input.readOnly).toBe(true);
  expect(screen.queryByText(/Threads come along/)).toBeNull();
});

it("opens project settings from the dashboard card in a sheet over the dashboard, with a workspace field and a close control", async () => {
  await openSettings();
  expect(screen.getByRole("dialog", { name: "Project settings" })).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Workspace" })).toBeTruthy();
  expect(screen.queryByLabelText("Settings navigation")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Close project settings" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Project settings" })).toBeNull());
});
