import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty, type Pending } from "./types";
import { DesktopApp } from "./DesktopApp";
import { openThreadFromHome } from "./home-test-helpers";

const push = vi.hoisted(() => ({ handlers: new Map<string, (e: { payload: unknown }) => void>(), changed(revision = 1) { push.handlers.get("host://changed")?.({ payload: { revision } }); } }));
const fixture = vi.hoisted(() => ({ status: "running", calls: [] as string[], pending: null as Pending | null, replies: [] as unknown[] }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string, args?: unknown) => {
  if (command === "respond") { fixture.replies.push(args); fixture.pending = null; return null; }
  if (command === "stop" || command === "launch") { fixture.calls.push(command); return null; }
  if (command === "snapshot_since") return { ...empty, full: true, revision: 1,
    accounts: [{ id: "a", name: "Work", provider: "codex", color: "blue" }],
    projects: [{ id: "Alpha", name: "Alpha project", path: "/fixture/Alpha", color: "#888", policy: "inherit", account: null, last: null }],
    sessions: [{ id: "t1", title: "Pending thread", project: "Alpha", account: "a", status: fixture.status, provider_id: "p1", updated: 100, messages: [], pending: fixture.pending, error: null }] };
  if (command === "updater_state") return { state: "idle" };
  return null;
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => { push.handlers.set(event, handler); return () => push.handlers.delete(event); }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
beforeEach(() => {
  localStorage.clear(); fixture.status = "running"; fixture.calls = []; fixture.pending = null; fixture.replies = [];
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function open() {
  render(<DesktopApp />);
  await openThreadFromHome("Pending thread");
}

it("Stop shows Stopping… at once, ignores repeat clicks, and clears when the thread leaves running", async () => {
  await open();
  const stop = (await screen.findAllByRole("button", { name: "Stop current turn and pause queue" }))[0];
  await userEvent.click(stop);
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Stopping…" }).length).toBeGreaterThan(0));
  for (const b of screen.getAllByRole("button", { name: "Stopping…" })) { expect(b.getAttribute("aria-busy")).toBe("true"); expect((b as HTMLButtonElement).disabled).toBe(true); }
  await userEvent.click(screen.getAllByRole("button", { name: "Stopping…" })[0]);
  expect(fixture.calls.filter(c => c === "stop")).toHaveLength(1);
  fixture.status = "interrupted";
  push.changed();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stopping…" })).toBeNull(), { timeout: 3000 });
});

it("Resume shows Resuming… at once, ignores repeat clicks, and clears when the thread runs", async () => {
  fixture.status = "interrupted";
  await open();
  await userEvent.click((await screen.findAllByRole("button", { name: "Resume" }))[0]);
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Resuming…" }).length).toBeGreaterThan(0));
  // The interrupted-threads toast action cannot be disabled (Sonner); its handler is guarded instead.
  const inThread = screen.getAllByRole("button", { name: "Resuming…" }).filter(b => !b.closest("[data-sonner-toaster]"));
  expect((inThread[0] as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
  expect(fixture.calls.filter(c => c === "launch")).toHaveLength(1);
  fixture.status = "running";
  push.changed();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Resuming…" })).toBeNull(), { timeout: 3000 });
});

it("forwards the session scope from a Codex MCP approval Review", async () => {
  fixture.status = "waiting";
  fixture.pending = {
    id: 92,
    method: "mcpServer/elicitation/request",
    params: {
      serverName: "freddai_computer",
      message: 'Allow freddai_computer to run "computer_windows"?',
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session"] },
    },
  };
  render(<DesktopApp />);
  // The thread's context menu lives on its project-card row (the radar rows have none).
  const card = await screen.findByRole("article", { name: "Project Alpha project", hidden: true });
  fireEvent.contextMenu(await within(card).findByText("Pending thread"));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Review decision…" }));
  const dialog = await screen.findByRole("dialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "Allow for this session" }));
  await waitFor(() => expect(fixture.replies).toEqual([{ session: "t1", requestId: "92", allow: true, answers: {}, scope: "session" }]));
});
