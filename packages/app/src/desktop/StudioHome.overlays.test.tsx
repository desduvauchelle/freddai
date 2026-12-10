import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { HomeView } from "./HomeView";
import { resolveHomeLaunch } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Project, Session } from "./types";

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

// Thread rows hand the id to the host, whose thread sheet (DesktopApp.studio-overlays.test.tsx) slides over the mounted dashboard.
it.each([
  ["a Pinned & running radar row", "overview", () => within(screen.getByRole("region", { name: "Pinned and running" })).getByRole("button", { name: /Busy one/ }), "run"],
  ["an Overview row", "overview", () => within(screen.getByRole("region", { name: "Recent" })).getByRole("button", { name: /Plain one/ }), "old"],
  ["a project-card thread row", "projects", () => within(screen.getByRole("article", { name: "Project Alpha" })).getByRole("button", { name: /Plain one/ }), "old"],
] as const)("%s opens the thread through the host and keeps the dashboard mounted", (_name, view, row, id) => {
  localStorage.setItem("freddai.home.studio.view", view);
  const props = base();
  render(<HomeView {...props} />);
  fireEvent.click(row());
  expect(props.onOpenThread).toHaveBeenCalledWith(id); stillMounted();
});

it("Studio: the card's new-thread button hands off to the host's new-thread sheet and the dashboard stays", () => {
  localStorage.setItem("freddai.home.studio.view", "projects");
  const props = base();
  render(<HomeView {...props} />);
  fireEvent.click(within(screen.getByRole("article", { name: "Project Alpha" })).getByRole("button", { name: /new thread/i }));
  expect(props.onNewThread).toHaveBeenCalledWith("alpha"); stillMounted();
});

it("Studio: a project-card board chip opens through the host's board sheet", () => {
  localStorage.setItem("freddai.home.studio.view", "projects");
  const onOpen = vi.fn(), onOpenHub = vi.fn();
  const board = { id: "b1", title: "Pipeline board", status: "live", scope: { kind: "project", id: "alpha" } } as never;
  const props = base({ boards: { boards: [board], onOpen, onOpenHub } });
  render(<HomeView {...props} />);
  fireEvent.click(within(screen.getByRole("article", { name: "Project Alpha" })).getByRole("button", { name: /Pipeline board/ }));
  expect(onOpen).toHaveBeenCalledWith("b1"); expect(props.onOpenThread).not.toHaveBeenCalled(); stillMounted();
});

it("Studio: a titlebar request opens Master Chief's sheet on the asked tab, once per request, without navigating", () => {
  const props = base();
  const view = render(<HomeView {...props} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(<HomeView {...props} chiefRequest={{ tab: "needs", seq: 1 }} />);
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("tab", { name: /Needs you/ }).getAttribute("aria-selected")).toBe("true");
  expect(props.commander!.onOpen).not.toHaveBeenCalled(); stillMounted();
});

it("The header button has no nested interactive element", () => {
  render(<HomeView {...base()} />);
  const left = screen.getByRole("complementary", { name: "Master Chief" });
  for (const b of Array.from(left.querySelectorAll("button"))) expect(b.querySelector("button, a, [role=button]")).toBeNull();
});

it("The Needs you badge counts what the tab lists, not the host's separate total", () => {
  commanderMock.needs = 8;
  const props = base();
  const first = render(<HomeView {...props} />);
  first.rerender(<HomeView {...props} chiefRequest={{ tab: "needs", seq: 1 }} />);
  expect(screen.getByRole("tab", { name: /Needs you/ }).textContent).toBe("Needs you"); // nothing listed, so no "8" badge
  first.unmount();
  commanderMock.proposals = [{ id: "p1", tool: "freddai_start_task", summary: "start a task", project: "alpha", arguments: {}, status: "pending", result: null, error: null, thread: null, created_at: "2026-11-07T10:00:00Z", decided_at: null, caller_thread: "c" }];
  const second = render(<HomeView {...props} />);
  second.rerender(<HomeView {...props} chiefRequest={{ tab: "needs", seq: 1 }} />);
  expect(screen.getByRole("tab", { name: /Needs you/ }).textContent).toBe("Needs you1");
  expect(screen.getByText("1 thing needs a decision from you.")).toBeTruthy();
});
