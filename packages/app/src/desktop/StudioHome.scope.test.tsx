import type { ComponentProps } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeView } from "./HomeView";
import { HOME_PROJECT_KEY, HOME_WORKSPACE_KEY } from "./home-view-options";
import { resolveHomeLaunch, type HomeLaunchPlan } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Project, Schedule, Session } from "./types";
import type { BoardMeta, BoardScope } from "../boards/boards-api";

const seen = vi.hoisted(() => ({ office: [] as { projects: { id: string }[]; sessions: { id: string }[]; schedules?: { id: string }[]; workspaces?: { id: string; projects: string[] }[] }[], stats: [] as { id: string }[][], widgets: [] as string[][] }));
vi.mock("../officeShared", () => ({ OfficeSwitch: (p: (typeof seen.office)[number]) => { seen.office.push(p); return <div data-testid="office" />; } }));
vi.mock("./VanityStats", () => ({ VanityStats: ({ sessions }: { sessions: { id: string }[] }) => { seen.stats.push(sessions); return null; } }));
vi.mock("../boards/HomeBoardWidgets", () => ({ HomeBoardWidgets: ({ boards }: { boards?: { boards: { id: string }[] } }) => { seen.widgets.push((boards?.boards ?? []).map(b => b.id)); return null; } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (_cmd: string, args: { date: string }) => ({ date: args.date, summary: null, running: false, error: null, threads: 0 })) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => <div /> }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
HTMLElement.prototype.scrollIntoView ??= () => {};
afterEach(() => { cleanup(); resetDrafts(); localStorage.clear(); seen.office = []; seen.stats = []; seen.widgets = []; });

const NOW = new Date(2026, 10, 4, 15, 0).getTime();
const project = (id: string, name: string): Project => ({ id, name, path: `/p/${id}`, color: "#888", policy: "inherit", account: null, last: null });
const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const thread = (id: string, proj: string): Session => ({ id, title: `Title ${id}`, project: proj, account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null });
const board = (id: string, scope: BoardScope): BoardMeta => ({ id, title: id, scope, scopeLabel: "", archived: false, version: 1, bytes: 1, hash: "h", createdAt: NOW, updatedAt: NOW, checkedAt: NOW, refresh: null, versions: [], status: "ok", statusDetail: null, nextRefreshAt: null, refreshable: false, lastViewedAt: NOW, idleSkippedAt: 0, idlePaused: false, link: `freddai://board/${id}` });
const projects = [project("alpha", "Alpha"), project("beta", "Beta"), project("gamma", "Gamma")];
const db = () => ({ accounts: [account], projects, sessions: [], preferences: { last_selected: "a" } }) as never;
const sched = (id: string, proj: string) => ({ id, project: proj, name: id, cron: "0 9 * * *", next_due: 0 }) as unknown as Schedule;
const setup = () => render(<HomeView {...({
  sessions: [thread("t-a", "alpha"), thread("t-b", "beta"), thread("t-g", "gamma")], projects, accounts: [account], now: NOW, canCreate: true,
  workspaces: [{ id: "w1", name: "Client work", projects: ["alpha", "beta"] }, { id: "w2", name: "Personal", projects: ["gamma"] }],
  schedules: [sched("s-a", "alpha"), sched("s-g", "gamma")],
  boards: { boards: [board("b-global", { kind: "global" }), board("b-w1", { kind: "workspace", id: "w1" }), board("b-w2", { kind: "workspace", id: "w2" }), board("b-alpha", { kind: "project", id: "alpha" }), board("b-beta", { kind: "project", id: "beta" })], onOpen: vi.fn(), onOpenHub: vi.fn() },
  onNewThread: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(), resolveLaunch: vi.fn((id: string): HomeLaunchPlan => resolveHomeLaunch(db(), id, "bypass")), onAddProject: vi.fn(), onCreateThread: vi.fn(async () => {}), onRespond: vi.fn(async () => {}),
} as unknown as ComponentProps<typeof HomeView>)} />);
const last = <T,>(a: T[]) => a[a.length - 1]!;

describe("Home scope bar", () => {
  it("sits above the Virtual Office with labelled workspace and project controls", () => {
    setup();
    const bar = screen.getByRole("group", { name: "Filter" });
    expect(bar.compareDocumentPosition(screen.getByRole("region", { name: "Virtual Office" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(bar).getByTitle("Filter by workspace or project")).toBeTruthy();
    // The view switcher stays in the bar below the Office.
    expect(screen.getByRole("radiogroup", { name: "Dashboard view" }).compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it("unscoped leaves the Office, boards and stats untouched", () => {
    setup();
    expect(last(seen.office).projects.map(p => p.id)).toEqual(["alpha", "beta", "gamma"]);
    expect(last(seen.stats).map(s => s.id)).toEqual(["t-a", "t-b", "t-g"]);
    expect(last(seen.widgets)).toEqual(["b-global", "b-w1", "b-w2", "b-alpha", "b-beta"]);
    expect(screen.queryByRole("button", { name: /Clear filter/ })).toBeNull();
  });

  it("a workspace scope filters the Office projects, sessions and schedules, the pinned boards and the stats, and persists", () => {
    setup();
    fireEvent.click(screen.getByTitle("Filter by workspace or project"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Client work" }));
    expect(localStorage.getItem(HOME_WORKSPACE_KEY)).toBe('"w1"');
    const office = last(seen.office);
    expect(office.projects.map(p => p.id)).toEqual(["alpha", "beta"]);
    expect(office.sessions.map(s => s.id)).toEqual(["t-a", "t-b"]);
    expect(office.schedules?.map(s => s.id)).toEqual(["s-a"]);
    expect(office.workspaces?.map(w => w.id)).toEqual(["w1"]);
    expect(last(seen.stats).map(s => s.id)).toEqual(["t-a", "t-b"]);
    expect(last(seen.widgets)).toEqual(["b-global", "b-w1", "b-alpha", "b-beta"]);
    expect(screen.queryByRole("article", { name: "Project Gamma" })).toBeNull();
  });

  it("a project scope narrows to that project plus global boards", () => {
    setup();
    fireEvent.click(screen.getByTitle("Filter by workspace or project"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Client work" }));
    fireEvent.click(screen.getByTitle("Filter by workspace or project"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Beta" }));
    expect(localStorage.getItem(HOME_PROJECT_KEY)).toBe('"beta"');
    expect(last(seen.office).projects.map(p => p.id)).toEqual(["beta"]);
    expect(last(seen.stats).map(s => s.id)).toEqual(["t-b"]);
    expect(last(seen.widgets)).toEqual(["b-global", "b-beta"]);
  });

  it("restores the persisted scope on mount and Clear returns to everything", () => {
    localStorage.setItem(HOME_WORKSPACE_KEY, '"w2"');
    setup();
    expect(screen.getByTitle("Filter by workspace or project").textContent).toBe("Personal");
    expect(last(seen.office).projects.map(p => p.id)).toEqual(["gamma"]);
    fireEvent.click(screen.getByTitle("Filter by workspace or project"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Everything" }));
    expect(last(seen.office).projects.map(p => p.id)).toEqual(["alpha", "beta", "gamma"]);
    expect(localStorage.getItem(HOME_WORKSPACE_KEY)).toBe('""');
  });

  it("a persisted workspace that no longer exists behaves as All", () => {
    localStorage.setItem(HOME_WORKSPACE_KEY, '"gone"');
    setup();
    expect(last(seen.office).projects.map(p => p.id)).toEqual(["alpha", "beta", "gamma"]);
  });
});
