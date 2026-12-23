import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";
import { homeThreadButton } from "./home-test-helpers";

const host = vi.hoisted(() => ({
  pinned: {} as Record<string, boolean>,
  calls: [] as Array<{ command: string; args: Record<string, unknown> }>,
  failPin: false,
  deleted: [] as string[],
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
  if (command === "snapshot_since") return { ...empty, full: true, revision: 1,
    projects: [{ id: "Alpha", name: "Alpha project", path: "/fixture/Alpha", color: "#888", policy: "inherit", account: null, last: null }],
    sessions: ["a", "b", "c", "gone"].map((id, i) => ({ id, title: `Thread ${id}`, project: "Alpha", account: "", status: "done", updated: 100 + i, messages: [], pending: null, error: null,
      pinned: !!host.pinned[id], ...(host.deleted.includes(id) ? { deleted_at: 5 } : {}) })) };
  if (command === "updater_state") return { state: "idle" };
  if (command === "thread_action") {
    host.calls.push({ command, args });
    if (host.failPin) throw new Error("host refused pin");
    host.pinned[args.session as string] = args.action === "pin";
  }
  return null;
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
beforeEach(() => {
  localStorage.clear(); host.pinned = {}; host.calls = []; host.failPin = false; host.deleted = [];
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The Home row (li) for a thread: the first one in document order (Pinned & running radar, else its project card). */
const rowFor = async (title: string) => (await homeThreadButton(title)).closest("li") as HTMLElement;

it("unpin goes to the host, then the local overlay entry is cleared", async () => {
  host.pinned = { a: true };
  render(<DesktopApp />);
  const row = await rowFor("Thread a");
  fireEvent.click(within(row).getByRole("button", { name: "Unpin thread" }));
  await waitFor(() => expect(host.calls).toEqual([{ command: "thread_action", args: { session: "a", action: "unpin", project: null } }]));
  await waitFor(() => expect(localStorage.getItem("freddai.threadPins")).toBeNull());
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Home", hidden: true })).queryByRole("button", { name: "Unpin thread" })).toBeNull());
});

it("a failed unpin clears the local entry and the thread shows the host value again", async () => {
  host.failPin = true; host.pinned = { a: true };
  render(<DesktopApp />);
  const row = await rowFor("Thread a");
  fireEvent.click(within(row).getByRole("button", { name: "Unpin thread" }));
  await waitFor(() => expect(host.calls).toHaveLength(1));
  await waitFor(() => expect(localStorage.getItem("freddai.threadPins")).toBeNull());
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Home", hidden: true })).getAllByRole("button", { name: "Unpin thread" }).length).toBeGreaterThan(0));
  expect((await screen.findAllByText(/host refused pin/)).length).toBeGreaterThan(0);
});

it("migrates local pins to the host once and clears the local store", async () => {
  host.pinned = { b: true }; host.deleted = ["gone"];
  localStorage.setItem("freddai.threadPins", JSON.stringify({ a: true, b: false, gone: true, unknown: true }));
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const view = render(<DesktopApp />);
  await waitFor(() => expect(localStorage.getItem("freddai.threadPins")).toBeNull());
  expect(host.calls.map(c => [c.args.session, c.args.action, c.args.project])).toEqual([["a", "pin", null], ["b", "unpin", null]]);
  expect(info).toHaveBeenCalledWith(JSON.stringify({ event: "desktop.thread_pins_migrated", pushed: 2, dropped: 2 }));
  view.rerender(<DesktopApp />);
  await rowFor("Thread a");
  expect(host.calls).toHaveLength(2);
  expect(info.mock.calls.filter(c => String(c[0]).includes("thread_pins_migrated"))).toHaveLength(1);
});
