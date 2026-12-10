import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";

const fixture = vi.hoisted(() => ({ count: 20, commander: false, status: "done", updatePending: false, pinned: {} as Record<string, boolean> }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string, args: unknown = {}) => {
  if (command === "snapshot_since") return { ...empty, full: true, revision: 1, host_update_pending: fixture.updatePending,
    projects: [...(fixture.commander ? [{ id: "cmd", name: "Commander", path: "/fixture/cmd", kind: "commander", color: "#888", policy: "inherit", account: null, last: null }] : []), ...["Alpha", "Beta"].map(id => ({ id, name: `${id} project`, path: `/fixture/${id}`, color: "#888", policy: "inherit", account: null, last: null }))],
    sessions: [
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
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); fixture.count = 20; fixture.commander = false; fixture.status = "done"; fixture.updatePending = false; fixture.pinned = {};
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const rows = () => within(document.querySelector<HTMLElement>('[aria-label="Thread list"]')!).queryAllByText(/^Thread \d\d$/).map(e => e.textContent);
const toggle = (name: string) => fireEvent.click(within(screen.getByRole("group", { name: "Thread view" })).getByRole("button", { name: `${name} view` }));

it("defaults to Projects and the Recent toggle shows the fifty newest threads across projects with project tags", async () => {
  fixture.count = 95;
  render(<DesktopApp />);
  await within(screen.getByLabelText("Thread list")).findByText("Thread 94");
  const group = screen.getByRole("group", { name: "Thread view" });
  expect(within(group).getByRole("button", { name: "Projects view" }).getAttribute("aria-pressed")).toBe("true");
  toggle("Recent");
  expect(rows()).toEqual(Array.from({ length: 50 }, (_, i) => `Thread ${94 - i}`));
  expect(screen.queryByText("Archived thread")).toBeNull();
  expect(screen.getAllByText(/^(Alpha|Beta) project$/).length).toBeGreaterThanOrEqual(20);
  expect(localStorage.getItem("freddai.threadNavView")).toBe('"recent"');
});

it("Show more reveals twenty more per click and Show less collapses back to fifty", async () => {
  fixture.count = 95;
  render(<DesktopApp />);
  await within(screen.getByLabelText("Thread list")).findByText("Thread 94");
  toggle("Recent");
  expect(rows()).toHaveLength(50);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(rows()).toHaveLength(70);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(rows()).toHaveLength(90);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(rows()).toHaveLength(95);
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show less" }));
  // Departing rows linger briefly for their exit animation.
  await waitFor(() => expect(rows()).toHaveLength(50));
  expect(screen.getByRole("button", { name: "Show more" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
});

it("restores the saved view and opens a thread from a Recent row", async () => {
  localStorage.setItem("freddai.threadNavView", '"recent"');
  render(<DesktopApp />);
  await within(screen.getByLabelText("Thread list")).findByText("Thread 19");
  expect(within(screen.getByRole("group", { name: "Thread view" })).getByRole("button", { name: "Recent view" }).getAttribute("aria-pressed")).toBe("true");
  const row = within(screen.getByLabelText("Thread list")).getByText("Thread 17").closest(".task-row")!;
  fireEvent.click(row);
  expect(row.getAttribute("aria-current")).toBe("true");
});

it("shows an empty state when there are no recent threads", async () => {
  fixture.count = 0;
  localStorage.setItem("freddai.threadNavView", '"recent"');
  render(<DesktopApp />);
  expect(await screen.findByText("No recent threads")).toBeTruthy();
});

it('shows one Commander entry, hides its own conversations, and keeps work it delegated visible in Projects and Recent', async () => {
  fixture.commander = true;
  render(<DesktopApp />);
  await within(screen.getByLabelText('Thread list')).findByText('Thread 19');
  // Tab order: Dashboard, Commander.
  expect(screen.getAllByRole('button', { name: 'Dashboard' }).at(-1)!.nextElementSibling).toBe(within(screen.getByLabelText('Threads')).getByRole('button', { name: 'Open Commander' }));
  expect(screen.queryByRole('region', { name: 'Commander threads' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'New task in Commander' })).toBeNull();
  expect(screen.queryByText('Commander main chat')).toBeNull();
  expect(within(screen.getByLabelText('Thread list')).getByText('Delegated work')).toBeTruthy();
  toggle('Recent');
  expect(screen.queryByText('Commander main chat')).toBeNull();
  expect(within(screen.getByLabelText('Thread list')).getByText('Delegated work')).toBeTruthy();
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

it("unpins a pinned thread from its row pin button without selecting the row", async () => {
  fixture.pinned = { t17: true };
  render(<DesktopApp />);
  const list = await screen.findByLabelText("Thread list");
  await within(list).findByText("Thread 17");
  const row = within(list).getByText("Thread 17").closest(".task-row")!;
  fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Unpin thread" }));
  expect(within(row as HTMLElement).queryByRole("button", { name: "Unpin thread" })).toBeNull();
  await waitFor(() => expect(fixture.pinned.t17).toBe(false));
  expect(row.getAttribute("aria-current")).toBeNull();
});

it.each(['running', 'starting', 'waiting', 'interrupted', 'done', 'failed'])('unpins a %s thread during a host update without changing selection', async status => {
  fixture.status = status; fixture.updatePending = true;
  localStorage.setItem('freddai.threadNavView', '"recent"');
  fixture.pinned = { t17: true };
  render(<DesktopApp />);
  const list = await screen.findByLabelText('Thread list');
  const row = (await within(list).findByText('Thread 17')).closest('.task-row') as HTMLElement;
  const pin = within(row).getByRole('button', { name: 'Unpin thread' }) as HTMLButtonElement;
  expect(pin.disabled).toBe(false);
  fireEvent.click(pin);
  await waitFor(() => expect(fixture.pinned.t17).toBe(false));
  expect(row.getAttribute('aria-current')).toBeNull();
});
