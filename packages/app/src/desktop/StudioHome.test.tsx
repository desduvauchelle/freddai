import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCommanderStore } from "./commander/useCommander";
afterEach(() => resetCommanderStore()); // the Master Chief store is module-level: keep tests independent
import { HomeView } from "./HomeView";
import { HomeTitlebarControls } from "./HomeTitlebarControls";
import { HOME_COLUMNS_KEY, columnsTemplate } from "./home-columns";
import { STUDIO_OFFICE_HEIGHT_KEY, STUDIO_VIEW_KEY } from "./studio-home";
import { resolveHomeLaunch, type HomeLaunchPlan } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Project, Session } from "./types";
import type { BoardMeta, BoardScope } from "../boards/boards-api";

const NOW = new Date(2026, 10, 4, 15, 0).getTime();
const project = (id: string, name: string, over: Partial<Project> = {}): Project => ({ id, name, path: `/p/${id}`, color: "#888", policy: "inherit", account: null, last: null, ...over });
const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Title ${id}`, project: "alpha", account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null, ...over });
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string, args: { date: string }) => cmd.startsWith("commander_") ? null : ({ date: args.date, summary: null, running: false, error: null, threads: 0 }) ) }));
vi.mock("./Dormouse", () => ({ Dormouse: ({ label }: { label: string }) => <div data-testid="dormouse" aria-label={label} /> }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
HTMLElement.prototype.scrollIntoView ??= () => {};
afterEach(() => { cleanup(); resetDrafts(); localStorage.clear(); });

const db = () => ({ accounts: [account], projects: [project("alpha", "Alpha"), project("beta", "Beta")], sessions: [], preferences: { last_selected: "a" } }) as never;
const props = (sessions: Session[], over: Record<string, unknown> = {}) => ({
  sessions, projects: [project("alpha", "Alpha"), project("beta", "Beta", { dashboard_hidden: true })], accounts: [account], now: NOW, canCreate: true,
  onNewThread: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(), resolveLaunch: vi.fn((id: string): HomeLaunchPlan => resolveHomeLaunch(db(), id, "bypass")), onAddProject: vi.fn(), onCreateThread: vi.fn(async () => {}), onRespond: vi.fn(async () => {}), ...over,
});

describe("Studio home", () => {
  it("renders the split layout with Master Chief, stats, switcher and Virtual Office toggle, and no Needs you block", () => {
    const waiting = thread("w", { pending: { id: 1, request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } } as never });
    render(<HomeView {...props([thread("1"), waiting], { commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}) }, native: false })} />);
    expect(screen.getByRole("region", { name: "Home" }).getAttribute("data-layout")).toBe("studio");
    expect(screen.getByRole("complementary", { name: "Master Chief" })).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "Dashboard view" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Stats and summaries" })).toBeTruthy();
    const office = screen.getByRole("region", { name: "Virtual Office" });
    expect(office.closest(".studio-right")).toBeTruthy();
    expect(office.closest(".studio-split")).toBe(screen.getByRole("complementary", { name: "Master Chief" }).parentElement);
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("the switcher offers By project, Overview and Scout; Scout swaps the cards, filters and stats for the Scout slot and persists", () => {
    const slot = vi.fn();
    render(<HomeView {...props([thread("1")])} scoutSlotRef={slot} />);
    const switcher = screen.getByRole("radiogroup", { name: "Dashboard view" });
    expect(within(switcher).getAllByRole("radio").map(r => r.textContent)).toEqual(["By project", "Overview", "Scout"]);
    expect(screen.queryByRole("region", { name: "Scout pane" })).toBeNull();
    fireEvent.click(within(switcher).getByRole("radio", { name: "Scout" }));
    const pane = screen.getByRole("region", { name: "Scout pane" });
    expect(slot).toHaveBeenCalledWith(pane);
    expect(pane.parentElement?.classList.contains("studio-scout")).toBe(true);
    expect(localStorage.getItem(STUDIO_VIEW_KEY)).toBe("scout");
    expect(screen.queryByRole("article", { name: "Project Alpha" })).toBeNull();
    expect(screen.getByRole("group", { name: "Filter" })).toBeTruthy(); // the scope bar scopes the Office above, so it stays in Scout
    expect(screen.queryByRole("region", { name: "Stats and summaries" })).toBeNull();
    fireEvent.click(within(switcher).getByRole("radio", { name: "By project" }));
    expect(screen.queryByRole("region", { name: "Scout pane" })).toBeNull();
    expect(screen.getByRole("article", { name: "Project Alpha" })).toBeTruthy();
  });

  it("follows the host's studioView when it owns the choice", () => {
    const onStudioView = vi.fn();
    render(<HomeView {...props([thread("1")])} studioView="scout" onStudioView={onStudioView} />);
    expect(screen.getByRole("region", { name: "Scout pane" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Dashboard view" })).getByRole("radio", { name: "Overview" }));
    expect(onStudioView).toHaveBeenCalledWith("overview");
  });

  it("shows project cards with no running badge (no chat count) and pinned threads first, and opens a thread", () => {
    const p = props([thread("1", { title: "Plain", updated: NOW - 100 }), thread("2", { title: "Pinned one", pinned: true, updated: NOW - 9000 }), thread("3", { title: "Busy", status: "running" })]);
    render(<HomeView {...p} />);
    const card = screen.getByRole("article", { name: "Project Alpha" });
    expect(within(card).queryByText(/\bchats?\b/)).toBeNull();
    expect(within(card).queryByRole("status", { name: /running/ })).toBeNull();
    expect(card.querySelector(".studio-running, .studio-card-stats")).toBeNull();
    const titles = within(card).getAllByRole("button").map(b => b.textContent).filter(t => ["Plain", "Pinned one", "Busy"].includes(t ?? ""));
    expect(titles[0]).toBe("Pinned one");
    fireEvent.click(within(card).getByRole("button", { name: /Pinned one/ }));
    expect(p.onOpenThread).toHaveBeenCalledWith("2");
  });

  it("renders running thread rows with the status dots", () => {
    const sessions = [thread("1", { title: "Busy", status: "running" }), thread("2", { title: "Done one" })];
    const view = render(<HomeView {...props(sessions)} />);
    const card = within(view.container).getByRole("article", { name: "Project Alpha" });
    const dots = Array.from(card.querySelectorAll(".home-recent li")).map(li => (li.querySelector(".state-dot") as HTMLElement).outerHTML);
    expect(dots.length).toBe(2);
    expect(dots.some(d => d.includes("state-In-progress"))).toBe(true);
  });

  it("has no second toolbar row: no search field and no Add project, Hidden, Call or New thread buttons", () => {
    render(<HomeView {...props([thread("1")], { native: true, commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}) } })} />);
    expect(document.querySelector(".studio-topbar")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    for (const name of ["Add project", "Show hidden projects", "Switch to Classic layout", "View options", "New thread"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("lists hidden projects once the shared Show hidden setting is on, and offers the count in the empty state", () => {
    const { unmount } = render(<HomeView {...props([thread("1")])} />);
    expect(screen.queryByRole("article", { name: "Project Beta" })).toBeNull();
    unmount();
    localStorage.setItem("freddai.home.showHidden", "true");
    render(<HomeView {...props([thread("1")])} />);
    expect(screen.getByRole("article", { name: "Project Beta" })).toBeTruthy();
  });

  it("persists the view switcher, renders Overview, and has no By workspace view", () => {
    const sessions = [thread("1", { title: "Pinned t", pinned: true }), thread("2", { title: "Runner", status: "running" }), thread("3", { title: "Old one", updated: NOW - 5000 })];
    render(<HomeView {...props(sessions, { workspaces: [{ id: "w1", name: "Client work", projects: ["alpha"] }] })} />);
    fireEvent.click(screen.getByRole("radio", { name: "Overview" }));
    expect(localStorage.getItem(STUDIO_VIEW_KEY)).toBe("overview");
    const feed = screen.getByRole("region", { name: "Pinned / following through" });
    expect(within(feed).getByText("Pinned t")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Running now" })).getByText("Runner")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Recent" })).getByText("Old one")).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "By workspace" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "By project" }));
    const group = screen.getByRole("region", { name: "Client work" });
    expect(within(group).getByRole("article", { name: "Project Alpha" })).toBeTruthy();
    expect(within(group).queryByText("Client work", { selector: ".studio-ws-badge" })).toBeNull();
  });

  it("shows no Pinned threads overlay and keeps active work above newer finished threads in Recent threads", () => {
    render(<HomeView {...props([
      thread("1", { title: "Finished", updated: NOW }),
      thread("2", { title: "Working", pinned: true, status: "running", updated: NOW - 100 }),
      thread("3", { title: "Saved", pinned: true }),
    ])} />);
    const titles = (name: string) => Array.from(screen.getByRole("region", { name }).querySelectorAll(".studio-row-title"), el => el.textContent);
    expect(titles("Recent threads")).toEqual(["Working", "Finished"]);
    expect(screen.queryByRole("region", { name: "Pinned threads" })).toBeNull();
  });

  it("orders the office and panels before the view bar, projects and stats", () => {
    render(<HomeView {...props([thread("1")], { projects: [project("alpha", "Alpha")] })} />);
    const pos = (el: Element) => Array.from(document.querySelectorAll("*")).indexOf(el);
    const office = screen.getByRole("region", { name: "Virtual Office" }), radar = screen.getByRole("region", { name: "Recent threads" });
    const bar = screen.getByRole("radiogroup", { name: "Dashboard view" }), card = screen.getByRole("article", { name: "Project Alpha" }), stats = screen.getByRole("region", { name: "Stats and summaries" });
    expect(office.parentElement).toBe(radar.parentElement);
    expect([office, bar, card, stats].map(pos)).toEqual([office, bar, card, stats].map(pos).sort((a, b) => a - b));
    expect(within(radar).getByText("Title 1")).toBeTruthy();
  });

  it("groups By project cards under workspace headers without a workspace tag in the card, and filters by the workspace dropdown", () => {
    const projects = [project("alpha", "Alpha"), project("beta", "Beta")];
    render(<HomeView {...props([thread("1"), thread("2", { project: "beta" })], { projects, workspaces: [{ id: "w1", name: "Client work", projects: ["alpha"] }, { id: "w2", name: "Personal", projects: ["beta"] }] })} />);
    const group = screen.getByRole("region", { name: "Client work" });
    const alpha = within(group).getByRole("article", { name: "Project Alpha" });
    expect(within(alpha).queryByText("Client work")).toBeNull();
    expect(alpha.querySelector(".studio-ws-badge")).toBeNull();
    expect(screen.getByRole("region", { name: "Personal" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Personal" })).toBeNull();
    fireEvent.click(screen.getByTitle("Filter by workspace or project"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Personal" }));
    expect(screen.queryByRole("article", { name: "Project Alpha" })).toBeNull();
    expect(screen.getByRole("article", { name: "Project Beta" })).toBeTruthy();
    fireEvent.click(screen.getByTitle("Filter by workspace or project"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Everything" }));
    expect(screen.getByRole("article", { name: "Project Alpha" })).toBeTruthy();
  });

  it("applies the view menu's column count to the project card grid", () => {
    localStorage.setItem(HOME_COLUMNS_KEY, "3");
    render(<HomeView {...props([thread("1")], { projects: [project("alpha", "Alpha"), project("beta", "Beta")] })} />);
    const grid = document.querySelector(".studio-grid") as HTMLElement;
    expect(grid.dataset.columns).toBe("3");
    expect(grid.style.gridTemplateColumns).toBe(columnsTemplate(3));
  });

  it("shows the dashboard model picker at the far right, after the workspace and project filters", () => {
    render(<HomeView {...props([thread("1")], { onHomeAccount: vi.fn(), onHomeSelection: vi.fn() })} />);
    const picker = screen.getByRole("group", { name: "Dashboard task agent" });
    const filters = screen.getByRole("group", { name: "Filter" });
    expect(filters.lastElementChild).toBe(picker);
  });

  it("workspace headings show only the name, no project or running counts", () => {
    render(<HomeView {...props([thread("1", { status: "running" })], { projects: [project("alpha", "Alpha")], workspaces: [{ id: "w1", name: "Client work", projects: ["alpha"] }] })} />);
    const head = screen.getByRole("region", { name: "Client work" }).querySelector(".studio-group-head") as HTMLElement;
    expect(head.textContent).toBe("Client work");
  });

  it("hides the per-project manager button on Studio cards", () => {
    const withManager = { onOpenManager: vi.fn(), managerWaiting: () => false };
    render(<HomeView {...props([thread("1")], withManager)} />);
    expect(within(screen.getByRole("article", { name: "Project Alpha" })).queryByRole("button", { name: "Manager" })).toBeNull();
  });

  it("uses the same dialog for small and large project lists", () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => project(`p${i}`, `Proj ${i}`));
    const six = make(6), { unmount } = render(<HomeView {...props([], { projects: six })} />);
    fireEvent.click(screen.getByTitle("Filter by workspace or project"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Proj 2" }));
    expect(screen.queryByRole("article", { name: "Project Proj 0" })).toBeNull();
    expect(screen.getByRole("article", { name: "Project Proj 2" })).toBeTruthy();
    unmount();
    render(<HomeView {...props([], { projects: make(7) })} />);
    fireEvent.click(screen.getByTitle("Filter by workspace or project"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Proj 3" }));
    expect(screen.getByRole("article", { name: "Project Proj 3" })).toBeTruthy();
    expect(screen.queryByRole("article", { name: "Project Proj 0" })).toBeNull();
  });

  it("renders the Virtual Office bare, 420px by default, resizable and remembered", () => {
    const { unmount } = render(<HomeView {...props([thread("1")])} />);
    const office = screen.getByRole("region", { name: "Virtual Office" });
    expect(office.querySelector(".studio-panel-head")).toBeNull();
    const top = office.parentElement as HTMLElement;
    expect(top.style.getPropertyValue("--studio-office-h")).toBe("420px");
    const handle = within(office).getByRole("separator", { name: "Resize Virtual Office" });
    fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
    expect(top.style.getPropertyValue("--studio-office-h")).toBe("500px");
    expect(localStorage.getItem(STUDIO_OFFICE_HEIGHT_KEY)).toBe("500");
    for (let i = 0; i < 40; i++) fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
    expect(localStorage.getItem(STUDIO_OFFICE_HEIGHT_KEY)).toBe("900");
    localStorage.setItem(STUDIO_OFFICE_HEIGHT_KEY, "333");
    unmount();
    render(<HomeView {...props([thread("1")])} />);
    expect((screen.getByRole("region", { name: "Virtual Office" }).parentElement as HTMLElement).style.getPropertyValue("--studio-office-h")).toBe("333px");
  });
});

describe("studio is the only home", () => {
  it("renders Studio even with a stale classic layout stored, and offers no layout switch in the titlebar or view menu", () => {
    localStorage.setItem("freddai.home.layout", "classic");
    render(<><HomeTitlebarControls hiddenCount={0} onAddProject={vi.fn()} /><HomeView {...props([thread("1")])} /></>);
    expect(screen.getByRole("region", { name: "Home" }).getAttribute("data-layout")).toBe("studio");
    expect(screen.queryByRole("button", { name: /layout/i })).toBeNull();
    fireEvent.pointerDown(screen.getByRole("button", { name: "View options" }), { button: 0, pointerType: "mouse" });
    expect(screen.queryByText("Layout")).toBeNull();
  });

  describe("boards", () => {
    const board = (id: string, title: string, scope: BoardScope): BoardMeta => ({ id, title, scope, scopeLabel: "", archived: false, version: 1, bytes: 1, hash: "h", createdAt: NOW - 5000, updatedAt: NOW - 1000, checkedAt: NOW - 1000, refresh: null, versions: [], status: "ok", statusDetail: null, nextRefreshAt: null, refreshable: false, lastViewedAt: NOW - 1000, idleSkippedAt: 0, idlePaused: false, link: `freddai://board/${id}` });
    const fixture = () => {
      const onOpen = vi.fn(), onOpenHub = vi.fn();
      const boards = { boards: [board("g", "Global pulse", { kind: "global" }), board("w", "Work digest", { kind: "workspace", id: "w1" }), board("p", "Alpha status", { kind: "project", id: "alpha" })], onOpen, onOpenHub };
      const workspaces = [{ id: "w1", name: "Work", color: "#111", projects: ["alpha"] }];
      return { boards, onOpen, onOpenHub, workspaces };
    };

    it("shows global, workspace and project boards in their Studio places and opens them", () => {
      const { boards, onOpen, onOpenHub, workspaces } = fixture();
      localStorage.setItem(STUDIO_VIEW_KEY, "project");
      render(<HomeView {...props([], { projects: [project("alpha", "Alpha")], boards, workspaces })} />);
      const global = screen.getByRole("group", { name: "Global boards" });
      const bar = screen.getByRole("radiogroup", { name: "Dashboard view" }).parentElement!;
      expect(global.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const ws = within(screen.getByRole("region", { name: "Work" })).getByRole("group", { name: "Boards in Work" });
      const card = screen.getByRole("article", { name: "Project Alpha" });
      const footer = within(card).getByRole("group", { name: "Boards in Alpha" });
      fireEvent.click(within(global).getByRole("button", { name: /Open board Global pulse/ }));
      fireEvent.click(within(ws).getByRole("button", { name: /Open board Work digest/ }));
      fireEvent.click(within(footer).getByRole("button", { name: /Open board Alpha status/ }));
      expect(onOpen.mock.calls.map(c => c[0])).toEqual(["g", "w", "p"]);
      expect(within(global).queryByRole("button", { name: /Work digest|Alpha status/ })).toBeNull();
      const all = within(global).getByRole("button", { name: "All boards" });
      expect(all.textContent).toBe("");
      const chipButtons = within(global).getAllByRole("button");
      expect(chipButtons[chipButtons.length - 1]).toBe(all);
      fireEvent.click(all);
      expect(onOpenHub).toHaveBeenCalledWith();
    });

    it("a saved By workspace view (removed) falls back to By project, workspace boards included", () => {
      const { boards, workspaces } = fixture();
      localStorage.setItem(STUDIO_VIEW_KEY, "workspace");
      render(<HomeView {...props([], { projects: [project("alpha", "Alpha")], boards, workspaces })} />);
      expect(screen.getByRole("radio", { name: "By project" }).getAttribute("aria-checked")).toBe("true");
      expect(within(screen.getByRole("region", { name: "Work" })).getByRole("group", { name: "Boards in Work" })).toBeTruthy();
    });
  });
});
