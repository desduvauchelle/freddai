import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty, type Pending } from "./types";
import { DesktopApp } from "./DesktopApp";
import { openThreadFromHome } from "./home-test-helpers";

const claudePending: Pending = { request_id: "req-1", request: { subtype: "can_use_tool", tool_name: "mcp__claude_ai_LUCY_GLOBAL__list_businesses", input: { q: "x" } } };
const fixture = vi.hoisted(() => ({ pending: null as unknown, replies: [] as unknown[] }));
const managerState = { project: { id: "mgr", name: "Alpha manager", path: "/a", objective: null, account: null, model: null }, thread_id: "mt", manages: "Alpha", status: { needs_you: 0, running: 0, done_today: 0 } };
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string, args?: { project?: string }) => {
  if (command === "respond") { fixture.replies.push(args); return null; }
  if (command === "commander_state") return args?.project === "Alpha" ? managerState : null;
  if (command === "commander_proposals" || command === "commander_todos" || command === "commander_activity") return [];
  if (command === "snapshot_since") return { ...empty, full: true, revision: 1,
    accounts: [{ id: "a", name: "Work", provider: "claude", color: "blue" }],
    projects: [
      { id: "Alpha", name: "Alpha project", path: "/a", color: "#888", policy: "inherit", account: null, last: null },
      { id: "mgr", name: "Alpha manager", path: "/a", color: "#888", policy: "inherit", account: null, last: null, kind: "manager", manages: "Alpha" },
    ],
    sessions: [
      { id: "t1", title: "Normal thread", project: "Alpha", account: "a", status: "waiting", provider_id: "p1", updated: 100, messages: [], pending: fixture.pending, error: null },
      { id: "mt", title: "Manager conversation", project: "mgr", account: "a", status: "waiting", provider_id: "p2", updated: 101, messages: [], pending: fixture.pending, error: null },
    ] };
  if (command === "updater_state") return { state: "idle" };
  return null;
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
beforeEach(() => {
  localStorage.clear(); fixture.pending = claudePending; fixture.replies = [];
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Studio's project cards have no Manager button; the Manager is reached from a project's room in the Virtual Office (classic SVG office here: the default campus is a canvas). */
async function openManager() {
  localStorage.setItem("freddai.office.version.v1", "v1");
  render(<DesktopApp />);
  fireEvent.click(await screen.findByRole("button", { name: "Give an order to Alpha project" }));
  fireEvent.click(await screen.findByRole("button", { name: "Manager for Alpha project" }));
  await screen.findByRole("region", { name: "Alpha project manager" });
}

it("a manager thread with a pending can_use_tool request shows the card inline, answering it calls respond", async () => {
  await openManager();
  const card = await screen.findByRole("region", { name: "Agent request" });
  expect(within(card).getByText("mcp__claude_ai_LUCY_GLOBAL__list_businesses")).toBeTruthy();
  // No needs-you counter anywhere; ChiefHistoryButton is a History shortcut in the Master Chief header.
  fireEvent.click(within(card).getByRole("button", { name: "Allow once" }));
  await waitFor(() => expect(fixture.replies).toEqual([{ session: "mt", requestId: '"req-1"', allow: true, answers: {}, scope: null }]));
});

it("a normal thread open in the pane shows the inline card and no duplicate toast for it", async () => {
  render(<DesktopApp />);
  await openThreadFromHome("Normal thread");
  await screen.findByRole("region", { name: "Agent request" });
  expect(screen.queryAllByTestId("approval-toast").filter(t => t.getAttribute("aria-label")?.includes("Normal thread"))).toHaveLength(0);
});

it("no approval toast renders over an open thread view, not even for another thread's request", async () => {
  render(<DesktopApp />);
  await openThreadFromHome("Normal thread");
  await screen.findByRole("region", { name: "Agent request" });
  expect(screen.queryAllByTestId("approval-toast")).toHaveLength(0);
});

it("a pending request this build cannot render is named in the thread and logged, never a bare Waiting row", async () => {
  fixture.pending = { id: 5 };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<DesktopApp />);
  await openThreadFromHome("Normal thread");
  const row = await screen.findByTestId("pending-unrenderable");
  expect(row.textContent).toMatch(/Approval needed: .*can't be answered here/);
  expect(errors.mock.calls.some(c => String(c[0]).includes("thread.pending.unrenderable") && String(c[0]).includes("t1"))).toBe(true);
});
