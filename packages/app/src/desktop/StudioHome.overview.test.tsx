import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { HomeView } from "./HomeView";
import { resolveHomeLaunch } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Project, Schedule, Session } from "./types";

const commanderMock = vi.hoisted(() => ({ needs: 8, proposals: [] as unknown[], todos: [] as unknown[] }));
vi.mock("./commander/useCommander", () => ({ useCommander: () => ({
  state: { thread_id: "chief-1", project: { id: "chief", name: "Freddie" }, status: { needs_you: commanderMock.needs, running: 1, done_today: 2 } },
  loaded: true, proposals: commanderMock.proposals, todos: commanderMock.todos, activity: [], error: "", refresh: async () => {}, exists: true }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ date: "", summary: null, running: false, error: null, threads: 0 })) }));
// The real animated mascot renders its own button (poke), which is what used to end up inside the header button.
vi.mock("./Dormouse", () => ({ Dormouse: () => <button type="button">poke</button> }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
HTMLElement.prototype.scrollIntoView ??= () => {};
afterEach(() => { cleanup(); resetDrafts(); localStorage.clear(); commanderMock.needs = 8; commanderMock.proposals = []; commanderMock.todos = []; });

const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const project: Project = { id: "alpha", name: "Alpha", path: "/p/alpha", color: "#888", policy: "inherit", account: null, last: null };
const NOW = Date.now();
const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Title ${id}`, project: "alpha", account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], ...over } as Session);
const base = (over: Record<string, unknown> = {}): ComponentProps<typeof HomeView> => ({
  sessions: [thread("run", { status: "running", title: "Busy one" }), thread("pin", { title: "Pinned one", pinned: true }), thread("old", { title: "Plain one" })],
  projects: [project], accounts: [account], now: NOW, canCreate: true, native: true,
  onNewThread: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(),
  resolveLaunch: vi.fn((id: string) => resolveHomeLaunch({ accounts: [account], projects: [project], sessions: [], preferences: { last_selected: "a" } } as never, id, "bypass")),
  commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}) }, renderThread: (id: string) => <div data-testid="convo">{id}</div>, ...over,
}) as unknown as ComponentProps<typeof HomeView>;
const stillMounted = () => expect(screen.getByRole("region", { name: "Home", hidden: true })).toBeTruthy();
const sheetShows = (id: string) => expect(within(screen.getByTestId("project-sheet-thread")).getByTestId("convo").textContent).toBe(id);


const H = 3600000;
const sched = (id: string, over: Partial<Schedule> = {}): Schedule => ({ id, name: `Task ${id}`, project: "alpha", account: "a", routing: "fixed", cron: "0 9 * * 1-5", timezone: "UTC", prompt: "p", enabled: true, options: {}, next_due: NOW + H, runs: [], ...over } as Schedule);
const failedRun = { id: "r", due: NOW - H, state: "failed", session: null, reason: "boom" };
const schedules = [
  sched("later", { next_due: NOW + 5 * H }), sched("paused", { enabled: false, next_due: NOW + H }),
  sched("soon", { next_due: NOW + 2 * H }), sched("bad", { next_due: NOW + 9 * H, runs: [failedRun] }),
];
const open = () => { localStorage.setItem("freddai.home.studio.view", "overview"); };
const card = (name: string) => screen.getByRole("region", { name });
const titles = (el: HTMLElement) => within(el).getAllByRole("listitem").map(li => li.textContent ?? "");

it("Overview renders one card per section inside the columns grid", () => {
  open(); localStorage.setItem("freddai.home.columns", "3");
  render(<HomeView {...base({ schedules })} />);
  const grid = card("Recent").closest(".studio-grid") as HTMLElement;
  expect(grid.dataset.columns).toBe("3");
  expect(grid.style.gridTemplateColumns).toContain("repeat(auto-fill");
  expect([...grid.querySelectorAll(":scope > .studio-card > section")].map(s => s.getAttribute("aria-label"))).toEqual(["Pinned / following through", "Running now", "Recent", "Scheduled"]);
});

it("hides empty thread cards but Scheduled shows its placeholder", () => {
  open();
  render(<HomeView {...base({ sessions: [thread("old", { title: "Plain one" })], schedules: [] })} />);
  expect(screen.queryByRole("region", { name: "Running now" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Pinned / following through" })).toBeNull();
  expect(within(card("Scheduled")).getByText("No scheduled tasks")).toBeTruthy();
});

it("lists the newest thread first inside a card", () => {
  open();
  render(<HomeView {...base({ sessions: [thread("a", { title: "Older", updated: NOW - 5000 }), thread("b", { title: "Newest", updated: NOW - 100 })] })} />);
  const t = titles(card("Recent"));
  expect(t[0]).toContain("Newest"); expect(t[1]).toContain("Older");
});

it("orders Scheduled: failed first and red, then soonest next run, paused last and dimmed", () => {
  open();
  render(<HomeView {...base({ schedules })} />);
  const rows = within(card("Scheduled")).getAllByRole("listitem");
  expect(rows.map(r => r.getAttribute("data-schedule"))).toEqual(["bad", "soon", "later", "paused"]);
  expect(rows[0].getAttribute("data-failed")).toBe("true");
  expect(rows[0].textContent).toMatch(/Failed/);
  expect(rows[1].getAttribute("data-failed")).toBeNull();
  expect(rows[3].getAttribute("data-dimmed")).toBe("true");
  expect(rows[0].textContent).toContain("Weekdays at");
});

it("clicking a scheduled row opens it in a sheet and the dashboard stays mounted", () => {
  open();
  const renderSchedule = vi.fn((s: Schedule) => <div data-testid="sched-detail">{s.id}</div>);
  render(<HomeView {...base({ schedules, renderSchedule })} />);
  fireEvent.click(within(card("Scheduled")).getByRole("button", { name: /Task soon/ }));
  expect(screen.getByTestId("sched-detail").textContent).toBe("soon");
  expect(within(screen.getByTestId("schedule-sheet")).getByTestId("sched-detail")).toBeTruthy();
  stillMounted();
});
