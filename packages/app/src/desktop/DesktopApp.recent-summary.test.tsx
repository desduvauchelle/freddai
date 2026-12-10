import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";

const fixture = vi.hoisted(() => ({ count: 20, unloaded: false, commander: false, status: "done", updatePending: false, pinned: {} as Record<string, boolean> }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string, args: unknown = {}) => {
  if (command === "snapshot_since") return { ...empty, full: true, revision: 1, host_update_pending: fixture.updatePending,
    projects: [...(fixture.commander ? [{ id: "cmd", name: "Commander", path: "/fixture/cmd", kind: "commander", color: "#888", policy: "inherit", account: null, last: null }] : []), ...["Alpha", "Beta"].map(id => ({ id, name: `${id} project`, path: `/fixture/${id}`, color: "#888", policy: "inherit", account: null, last: null }))],
    sessions: [
      ...(fixture.commander ? [
        { id: 'cmd-main', title: 'Commander main chat', project: 'cmd', account: '', status: 'running', updated: 99999, messages: [] },
        { id: 'delegated', title: 'Hidden delegated work', project: 'Alpha', origin: { kind: 'commander' }, account: '', status: 'running', updated: 99998, messages: [] },
      ] : []),
      ...Array.from({ length: fixture.count }, (_, i) => ({ id: `t${i}`, title: `Thread ${String(i).padStart(2, "0")}`, project: i % 2 ? "Alpha" : "Beta", account: "", status: fixture.status, updated: 100 + i, messages: [], ...(fixture.unloaded ? { transcriptLoaded: false, summary: { message_count: 4, user_message_count: 2, first_user_text: `First ask ${i}`, last_assistant_text: `Reply ${i}`, last_message_at: 100 + i } } : {}), pending: null, error: null, pinned: !!fixture.pinned[`t${i}`] })),
      ...(fixture.count ? [{ id: "gone", title: "Archived thread", project: "Alpha", account: "", status: "archived", archived: true, updated: 9999, messages: [], pending: null, error: null }] : []),
    ] };
  if (command === "updater_state") return { state: "idle" };
  if (command === "thread_action") {
    const a = args as { session: string; action: string };
    if (a.action === "pin" || a.action === "unpin") fixture.pinned[a.session] = a.action === "pin";
  }
  return null;
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); fixture.count = 20; fixture.unloaded = false; fixture.commander = false; fixture.status = "done"; fixture.updatePending = false; fixture.pinned = {};
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });


const toggle = (name: string) => fireEvent.click(within(screen.getByRole("group", { name: "Thread view" })).getByRole("button", { name: `${name} view` }));

it("Recent lists threads whose transcripts are not loaded (summary only, no messages)", async () => {
  fixture.count = 1021; fixture.unloaded = true;
  render(<DesktopApp />);
  await screen.findByRole("group", { name: "Thread view" });
  toggle("Recent");
  expect(screen.queryByText("No recent threads")).toBeNull();
  const list = within(document.querySelector<HTMLElement>('[aria-label="Thread list"]')!);
  await waitFor(() => expect(document.querySelectorAll(".thread-presence").length).toBe(50));
  expect(list.queryByText("No recent threads")).toBeNull();
});
