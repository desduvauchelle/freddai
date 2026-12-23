import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { HomeView } from "./HomeView";
import { resolveHomeLaunch } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Project, Schedule, Session } from "./types";

vi.mock("./commander/useCommander", () => ({ useCommander: () => ({ state: null, loaded: true, proposals: [], todos: [], activity: [], error: "", refresh: async () => {}, exists: false }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ date: "", summary: null, running: false, error: null, threads: 0 })) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => <button type="button">poke</button> }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
HTMLElement.prototype.scrollIntoView ??= () => {};
afterEach(() => { cleanup(); resetDrafts(); localStorage.clear(); });

const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const proj = (id: string, name: string): Project => ({ id, name, path: `/p/${id}`, color: "#888", policy: "inherit", account: null, last: null });
const projects = [proj("pa", "Alpha"), proj("pb", "Beta")];
const NOW = Date.now();
const thread = (id: string, project: string): Session => ({ id, title: `Title ${id}`, project, account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [] } as unknown as Session);
const sched = (id: string, project: string): Schedule => ({ id, name: `Task ${id}`, project, account: "a", routing: "fixed", cron: "0 9 * * 1-5", timezone: "UTC", prompt: "p", enabled: true, options: {}, next_due: NOW + 3600000, runs: [] } as unknown as Schedule);
const base = (over: Record<string, unknown> = {}): ComponentProps<typeof HomeView> => ({
  sessions: [thread("t1", "pa"), thread("t2", "pb")], projects, accounts: [account], now: NOW, canCreate: true, native: true,
  schedules: [sched("s1", "pa"), sched("s2", "pa"), sched("s3", "pb")],
  onNewThread: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(), onSetProjectPinned: vi.fn(), onSetProjectHidden: vi.fn(),
  resolveLaunch: vi.fn((id: string) => resolveHomeLaunch({ accounts: [account], projects, sessions: [], preferences: { last_selected: "a" } } as never, id, "bypass")),
  ...over,
}) as unknown as ComponentProps<typeof HomeView>;
const kebab = (name: string) => fireEvent.pointerDown(screen.getByRole("button", { name: `More actions for ${name}` }), { button: 0, ctrlKey: false });

it("project menu lists Scheduled tasks (n) and opens that project's schedules in a sheet", async () => {
  const renderProjectSchedules = vi.fn((id: string) => <div data-testid="proj-schedules">{id}</div>);
  render(<HomeView {...base({ renderProjectSchedules })} />);
  kebab("Alpha");
  expect(screen.getByRole("menuitem", { name: /Pin project/ })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: /Hide project/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "Scheduled tasks (2)" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Scheduled tasks — Alpha")).toBeTruthy();
  expect(within(dialog).getByTestId("proj-schedules").textContent).toBe("pa");
  expect(renderProjectSchedules).toHaveBeenCalledWith("pa", expect.any(Function));
});

it("shows Beta's own count", () => {
  render(<HomeView {...base({ renderProjectSchedules: () => null })} />);
  kebab("Beta");
  expect(screen.getByRole("menuitem", { name: "Scheduled tasks (1)" })).toBeTruthy();
});

it("omits the item without renderProjectSchedules", () => {
  render(<HomeView {...base()} />);
  kebab("Alpha");
  expect(screen.getByRole("menuitem", { name: /Pin project/ })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: /Scheduled tasks/ })).toBeNull();
});
