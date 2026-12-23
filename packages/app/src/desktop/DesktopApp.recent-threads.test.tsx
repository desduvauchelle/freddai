import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";
import { homeThreadButton } from "./home-test-helpers";
import { dashboardFixture, FIXTURE_SCHEDULES } from "../scoutBucketThreads.fixture";

const fixture = vi.hoisted(() => ({ bucket: false, count: 20, commander: false, status: "done", updatePending: false, pinned: {} as Record<string, boolean> }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string, args: unknown = {}) => {
  if (command === "snapshot_since") return { ...empty, full: true, revision: 1, host_update_pending: fixture.updatePending,
    projects: [...(fixture.commander ? [{ id: "cmd", name: "Commander", path: "/fixture/cmd", kind: "commander", color: "#888", policy: "inherit", account: null, last: null }] : []), ...["Alpha", "Beta"].map(id => ({ id, name: `${id} project`, path: `/fixture/${id}`, color: "#888", policy: "inherit", account: null, last: null }))],
    schedules: fixture.bucket ? FIXTURE_SCHEDULES.map(sc => ({ ...sc, project: "Alpha", account: "", routing: "", cron: "*/15 * * * *", timezone: "UTC", enabled: true, options: {}, next_due: 0, runs: [] })) : [],
    sessions: [
      ...(fixture.bucket ? dashboardFixture().threads.map(t => ({ ...t, project: "Alpha", account: "" })) : []),
      ...(fixture.commander ? [
        { id: 'cmd-main', title: 'Commander main chat', project: 'cmd', account: '', status: 'running', updated: 99999, messages: [] },
        { id: 'delegated', title: 'Delegated work', project: 'Alpha', origin: { kind: 'commander' }, account: '', status: 'running', updated: 99998, messages: [] },
      ] : []),
      ...Array.from({ length: fixture.count }, (_, i) => ({ id: `t${i}`, title: `Thread ${String(i).padStart(2, "0")}`, project: i % 2 ? "Alpha" : "Beta", account: "", status: fixture.status, updated: 100 + i, messages: [], pending: null, error: null, pinned: !!fixture.pinned[`t${i}`] })),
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
  localStorage.clear(); fixture.bucket = false; fixture.count = 20; fixture.commander = false; fixture.status = "done"; fixture.updatePending = false; fixture.pinned = {};
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const overview = () => fireEvent.click(within(screen.getByRole("radiogroup", { name: "Dashboard view" })).getByRole("radio", { name: "Overview" }));

it("restores the saved Overview view and opens a thread from its Recent card", async () => {
  localStorage.setItem("freddai.home.studio.view", "overview");
  render(<DesktopApp />);
  const recent = await screen.findByRole("region", { name: "Recent" });
  expect(within(screen.getByRole("radiogroup", { name: "Dashboard view" })).getByRole("radio", { name: "Overview" }).getAttribute("aria-checked")).toBe("true");
  expect(within(recent).getByText("Thread 19")).toBeTruthy();
  fireEvent.click(within(recent).getByText("Thread 17").closest("button")!);
  const sheet = await screen.findByRole("dialog", { name: "Thread" });
  expect(within(sheet).getAllByText("Thread 17").length).toBeGreaterThan(0);
});

it('Home hides the Commander\'s own conversations and keeps work it delegated visible in By project and Overview', async () => {
  fixture.commander = true;
  render(<DesktopApp />);
  await homeThreadButton('Delegated work');
  expect(screen.queryByText('Commander main chat')).toBeNull();
  overview();
  await screen.findByRole("region", { name: "Running now" });
  expect(screen.queryByText('Commander main chat')).toBeNull();
  expect(within(screen.getByRole("region", { name: "Running now" })).getByText('Delegated work')).toBeTruthy();
});

it("explains the missing project after typing a new-thread draft", async () => {
  render(<DesktopApp />);
  fireEvent.click(await screen.findByRole('button', { name: /^New thread$/ }));
  const prompt = await screen.findByRole('textbox', { name: 'Task prompt' });
  expect(screen.queryByText('Choose a project above to send your message.')).toBeNull();
  fireEvent.change(prompt, { target: { value: 'Help with this task' } });
  expect(screen.getByText('Choose a project above to send your message.').getAttribute('role')).toBe('status');
  expect(screen.getByRole('button', { name: /^Start thread$/ }).getAttribute('aria-describedby')).toBe('new-thread-project-required');
  fireEvent.change(prompt, { target: { value: '  ' } });
  expect(screen.queryByText('Choose a project above to send your message.')).toBeNull();
});

const pinOf = (button: HTMLElement) => within(button.closest('li') as HTMLElement).getByRole('button', { name: 'Unpin thread' }) as HTMLButtonElement;

it("unpins a pinned thread from its row pin button without opening the thread", async () => {
  fixture.pinned = { t17: true };
  render(<DesktopApp />);
  const row = await homeThreadButton("Thread 17");
  const pin = pinOf(row);
  fireEvent.click(pin);
  await waitFor(() => expect(fixture.pinned.t17).toBe(false));
  expect(screen.queryByRole("dialog", { name: "Thread" })).toBeNull();
});

it.each(['running', 'starting', 'waiting', 'interrupted', 'done', 'failed'])('unpins a %s thread during a host update without opening the thread', async status => {
  fixture.status = status; fixture.updatePending = true;
  fixture.pinned = { t17: true };
  render(<DesktopApp />);
  const row = await homeThreadButton('Thread 17');
  const pin = pinOf(row);
  expect(pin.disabled).toBe(false);
  fireEvent.click(pin);
  await waitFor(() => expect(fixture.pinned.t17).toBe(false));
  expect(screen.queryByRole("dialog", { name: "Thread" })).toBeNull();
});

it("Home lists a quiet Scout-bucket poll thread only when it needs you or reported something, and never loses the rest", async () => {
  fixture.bucket = true; fixture.count = 0;
  render(<DesktopApp />);
  await homeThreadButton("Fix the login bug");
  const home = await screen.findByRole("region", { name: "Home", hidden: true });
  const rows = (title: string) => [...home.querySelectorAll<HTMLElement>(".studio-row-open, .home-recent-open")].filter(b => within(b).queryByText(title));
  // 3 of the 55 "Check demo requests" threads are shown at most (waiting, failed, report); the 50 quiet polls and the running one are not.
  expect(rows("Check demo requests").length).toBeLessThanOrEqual(3);
  expect(rows("Check demo requests").length).toBeGreaterThan(0);
  expect(rows("Scout skill finished")).toHaveLength(0);
  expect(rows("Weekly digest").length).toBeGreaterThan(0);
});
