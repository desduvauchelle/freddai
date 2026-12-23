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
const setup = (list: Project[] = projects, ws = [{ id: "w1", name: "Client work", projects: ["alpha", "beta"] }, { id: "w2", name: "Personal", projects: ["gamma"] }]) => render(<HomeView {...({
  sessions: [thread("t-a", "alpha"), thread("t-b", "beta"), thread("t-g", "gamma")], projects: list, accounts: [account], now: NOW, canCreate: true,
  workspaces: ws,
  schedules: [sched("s-a", "alpha"), sched("s-g", "gamma")],
  boards: { boards: [board("b-global", { kind: "global" }), board("b-w1", { kind: "workspace", id: "w1" }), board("b-w2", { kind: "workspace", id: "w2" }), board("b-alpha", { kind: "project", id: "alpha" }), board("b-beta", { kind: "project", id: "beta" })], onOpen: vi.fn(), onOpenHub: vi.fn() },
  onNewThread: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(), resolveLaunch: vi.fn((id: string): HomeLaunchPlan => resolveHomeLaunch(db(), id, "bypass")), onAddProject: vi.fn(), onCreateThread: vi.fn(async () => {}), onRespond: vi.fn(async () => {}),
} as unknown as ComponentProps<typeof HomeView>)} />);
const last = <T,>(a: T[]) => a[a.length - 1]!;

const open = () => { fireEvent.click(screen.getByTitle("Filter by workspace or project")); return screen.getByRole("dialog"); };
const SEARCH = "Search workspaces and projects";

describe("Filter dashboard search", () => {
  it("focuses the search input when the dialog opens and resets the query on reopen", () => {
    setup();
    const dialog = open();
    const input = within(dialog).getByRole("searchbox", { name: SEARCH }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "alp" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((within(open()).getByRole("searchbox", { name: SEARCH }) as HTMLInputElement).value).toBe("");
  });

  it("filters workspaces and projects independently, case-insensitively, hiding empty sections", () => {
    setup();
    const dialog = open();
    const input = within(dialog).getByRole("searchbox", { name: SEARCH });
    fireEvent.change(input, { target: { value: "PERS" } });
    expect(within(dialog).getByRole("button", { name: "Personal" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Client work" })).toBeNull();
    expect(within(dialog).queryByRole("region", { name: "Projects" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Everything" })).toBeNull();
    fireEvent.change(input, { target: { value: "gam" } });
    expect(within(dialog).queryByRole("region", { name: "Workspaces" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Gamma" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Alpha" })).toBeNull();
  });

  it("shows No matches when nothing matches", () => {
    setup();
    const dialog = open();
    fireEvent.change(within(dialog).getByRole("searchbox", { name: SEARCH }), { target: { value: "zzz" } });
    expect(within(dialog).getByText("No matches")).toBeTruthy();
  });

  it("Enter chooses the first workspace match, else the first project match", () => {
    setup();
    let dialog = open();
    fireEvent.change(within(dialog).getByRole("searchbox", { name: SEARCH }), { target: { value: "e" } });
    fireEvent.keyDown(within(dialog).getByRole("searchbox", { name: SEARCH }), { key: "Enter" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(localStorage.getItem(HOME_WORKSPACE_KEY)).toBe('"w1"');
    dialog = open();
    const input = within(dialog).getByRole("searchbox", { name: SEARCH });
    fireEvent.change(input, { target: { value: "bet" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(localStorage.getItem(HOME_PROJECT_KEY)).toBe('"beta"');
  });

  const withHidden = (...ids: string[]) => projects.map(p => ids.includes(p.id) ? { ...p, dashboard_hidden: true } : p);
  const labels = (dialog: HTMLElement) => within(dialog).getAllByRole("button").map(b => b.textContent);

  it("lists hidden projects after visible ones with a Hidden tag, and searches them", () => {
    setup(withHidden("alpha"));
    const dialog = open();
    expect(labels(dialog)).toEqual(["Everything", "Client work", "Personal", "Beta", "Gamma", "AlphaHidden"]);
    expect(within(dialog).getByRole("button", { name: "Alpha" }).getAttribute("data-hidden")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Beta" }).getAttribute("data-hidden")).toBeNull();
    fireEvent.change(within(dialog).getByRole("searchbox", { name: SEARCH }), { target: { value: "alp" } });
    expect(labels(dialog)).toEqual(["AlphaHidden"]);
  });

  it("choosing a hidden project scopes the whole dashboard to it and shows its card without the global Show hidden setting", () => {
    setup(withHidden("alpha"));
    expect(screen.queryByRole("article", { name: "Project Alpha" })).toBeNull();
    fireEvent.click(within(open()).getByRole("button", { name: "Alpha" }));
    expect(localStorage.getItem(HOME_PROJECT_KEY)).toBe('"alpha"');
    expect(screen.getByTitle("Filter by workspace or project").textContent).toBe("Alpha");
    expect(last(seen.office).projects.map(p => p.id)).toEqual(["alpha"]);
    expect(last(seen.office).sessions.map(s => s.id)).toEqual(["t-a"]);
    expect(last(seen.stats).map(s => s.id)).toEqual(["t-a"]);
    expect(last(seen.widgets)).toEqual(["b-global", "b-alpha"]);
    expect(screen.getByRole("article", { name: "Project Alpha" })).toBeTruthy();
    expect(screen.queryByText(/is hidden from the dashboard/)).toBeNull();
    expect(within(open()).getByRole("button", { name: "Alpha" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("a workspace whose projects are all hidden can still be chosen", () => {
    setup(withHidden("gamma"));
    fireEvent.click(within(open()).getByRole("button", { name: "Personal" }));
    expect(localStorage.getItem(HOME_WORKSPACE_KEY)).toBe('"w2"');
    expect(screen.getByTitle("Filter by workspace or project").textContent).toBe("Personal");
    expect(last(seen.office).projects.map(p => p.id)).toEqual(["gamma"]);
    expect(last(seen.stats).map(s => s.id)).toEqual(["t-g"]);
  });

  it("arrow keys move the highlight (wrapping) and Enter picks the highlighted row", () => {
    setup();
    const dialog = open();
    const input = within(dialog).getByRole("searchbox", { name: SEARCH });
    const active = () => dialog.querySelector("[data-active]")?.textContent;
    expect(active()).toBe("Everything");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(active()).toBe("Client work");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(active()).toBe("Gamma");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(active()).toBe("Beta");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(localStorage.getItem(HOME_PROJECT_KEY)).toBe('"beta"');
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the highlight follows the mouse and resets to the first row when the query changes", () => {
    setup();
    const dialog = open();
    const input = within(dialog).getByRole("searchbox", { name: SEARCH });
    fireEvent.mouseMove(within(dialog).getByRole("button", { name: "Gamma" }));
    expect(dialog.querySelector("[data-active]")?.textContent).toBe("Gamma");
    fireEvent.change(input, { target: { value: "a" } });
    expect(dialog.querySelector("[data-active]")?.textContent).toBe("Personal");
  });
});
