import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";
import { RESTART_NOW_LABEL } from "./host-update";

const push = vi.hoisted(() => ({ handlers: new Map<string, (e: { payload: unknown }) => void>(), changed(revision = 1) { push.handlers.get("host://changed")?.({ payload: { revision } }); } }));
const fixture = vi.hoisted(() => ({ calls: [] as string[], hostUpdatePending: false, stopFails: false, running: 1 }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string) => {
  fixture.calls.push(command);
  if (command === "stop" && fixture.stopFails) throw new Error("Stop exploded");
  if (command === "restart_host_now") return { interrupted: [], forced: false, resume: [] };
  if (command === "snapshot_since") return { ...empty, full: true, revision: 1, host_update_pending: fixture.hostUpdatePending,
    accounts: [{ id: "a", name: "Work", provider: "codex", color: "blue" }],
    projects: [{ id: "Alpha", name: "Alpha project", path: "/fixture/Alpha", color: "#888", policy: "inherit", account: null, last: null }],
    sessions: Array.from({ length: fixture.running }, (_, i) => ({ id: `t${i + 1}`, title: i ? `Toast thread ${i + 1}` : "Toast thread", project: "Alpha", account: "a", status: "running", provider_id: `p${i + 1}`, updated: 100, messages: [], pending: null, error: null })) };
  if (command === "updater_state") return { state: "idle" };
  return null;
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => { push.handlers.set(event, handler); return () => push.handlers.delete(event); }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); fixture.calls = []; fixture.hostUpdatePending = false; fixture.stopFails = false; fixture.running = 1;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.setPointerCapture = () => {};
  HTMLElement.prototype.releasePointerCapture = () => {};
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("the Restart now toast action restarts the host", async () => {
  fixture.hostUpdatePending = true;
  render(<DesktopApp />);
  const action = await screen.findByRole("button", { name: RESTART_NOW_LABEL });
  expect(action.closest("[data-sonner-toaster]")).not.toBeNull();
  await userEvent.click(action);
  await waitFor(() => expect(fixture.calls).toContain("restart_host_now"));
});

it("the host update toast names what is happening and does not re-show when the running-thread count changes", async () => {
  fixture.hostUpdatePending = true;
  render(<DesktopApp />);
  expect(await screen.findByText("New Freddai build installed. It switches over automatically when the running thread finishes.")).toBeTruthy();
  const polls = () => fixture.calls.filter(c => c === "snapshot_since").length;
  const before = polls();
  fixture.running = 2;
  push.changed();
  await waitFor(() => expect(polls()).toBeGreaterThan(before), { timeout: 6000 });
  await waitFor(() => expect(screen.getAllByLabelText("Thread list").length).toBeGreaterThan(0));
  await new Promise(r => setTimeout(r, 300));
  expect(screen.queryByText(/the 2 running threads finish/)).toBeNull();
  expect(screen.getAllByText(/New Freddai build installed/)).toHaveLength(1);
}, 15000);

it("an error toast stays until dismissed, and Dismiss clears the error", async () => {
  fixture.stopFails = true;
  render(<DesktopApp />);
  await userEvent.click(await within(screen.getByLabelText("Thread list")).findByText("Toast thread"));
  await userEvent.click((await screen.findAllByRole("button", { name: "Stop current turn and pause queue" }))[0]);
  const message = await screen.findByText(/Stop exploded/);
  expect(message.closest("[data-sonner-toaster]")).not.toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(screen.queryByText(/Stop exploded/)).toBeNull(), { timeout: 3000 });
});
