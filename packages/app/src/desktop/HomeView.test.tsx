import type { ComponentProps } from "react";
import { ContextMenuItem } from '@freddai/ui/components/context-menu';
import { resetDrafts, getDraft, setDraft, newThreadDraftKey } from "./drafts";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCommanderStore } from "./commander/useCommander";
afterEach(() => resetCommanderStore()); // the Master Chief store is module-level: keep tests independent
import { HomeView, homeProjects } from "./HomeView";
import userEvent from "@testing-library/user-event";
import { showAndTell } from "./show-and-tell/showAndTell";
import { HomeTitlebarControls } from "./HomeTitlebarControls";
import { SHOW_HIDDEN_KEY } from "./home-view-options";
import { resolveHomeLaunch, type HomeLaunchPlan } from "./home-launch";
import type { Account, Project, Session } from "./types";

const NOW = new Date(2026, 10, 4, 15, 0).getTime();
const MIDNIGHT = new Date(2026, 10, 4).getTime();
const project = (id: string, name: string): Project => ({ id, name, path: `/p/${id}`, color: "#888", policy: "inherit", account: null, last: null });
const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Title ${id}`, project: "alpha", account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null, ...over });
const pending = { id: 1, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } };
// Read-only host stub: summaries never reach a real host or provider in tests.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string, args: { date: string }) => cmd.startsWith("commander_") ? null : ({ date: args.date, summary: null, running: false, error: null, threads: 0 }) ) }));
vi.mock("./Dormouse", () => ({ Dormouse: ({ label }: { label: string }) => <div data-testid="dormouse" aria-label={label} /> }));
const mic = vi.hoisted(() => ({ ready: false }));
// Dictation controller stand-in: mirrors the real MicButton, which renders nothing unless dictation is ready.
vi.mock("./VoiceControls", () => ({
  MicButton: ({ onText }: { onText: (t: string, b: HTMLElement) => void }) => mic.ready ? <button type="button" aria-label="Dictate" onClick={e => onText("ship it", e.currentTarget)} /> : null,
  VoiceNotice: () => null,
}));
afterEach(() => { vi.restoreAllMocks(); cleanup(); resetDrafts(); mic.ready = false; localStorage.removeItem(SHOW_HIDDEN_KEY); localStorage.removeItem("freddai.home.recentThreads"); localStorage.removeItem("freddai.home.columns"); });

const db = (over: Record<string, unknown> = {}) => ({ accounts: [account], projects: [project("alpha", "Alpha"), project("beta", "Beta")], sessions: [], preferences: { last_selected: "a" }, ...over }) as never;
const props = (sessions: Session[], projects = [project("alpha", "Alpha"), project("beta", "Beta")]) => ({
  sessions, projects, accounts: [account], now: NOW, canCreate: true,
  onNewThread: vi.fn(), onOpenThread: vi.fn(), resolveLaunch: vi.fn((id: string): HomeLaunchPlan => resolveHomeLaunch(db(), id, "bypass")), onAddProject: vi.fn(), onCreateThread: vi.fn(async () => {}), onRespond: vi.fn(async () => {}),
});

HTMLElement.prototype.scrollIntoView ??= () => {};
function chooseDashboard(label: string, option: string) {
  if (!screen.queryByRole('dialog')) fireEvent.click(screen.getByRole('button', { name: 'Assistant and difficulty' }));
  screen.queryByRole('button', { name: '← Levels' }) && fireEvent.click(screen.getByRole('button', { name: '← Levels' }));
  if (label === 'Difficulty') fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
  else if (screen.queryByRole('button', { name: /Back to assistants/ })) fireEvent.click(screen.getByRole('button', { name: /Back to assistants/ }));
  fireEvent.click(screen.getByRole('button', { name: option }));
}
it("lists all projects in their configured order regardless of thread activity", () => {
  const projects = [project("alpha", "Alpha"), project("beta", "Beta"), project("gamma", "Gamma"), project("empty", "Empty")];
  const rows = homeProjects([
    thread("1", { project: "alpha", updated: NOW - 5000 }),
    thread("2", { project: "beta", updated: NOW - 1000 }),
    thread("3", { project: "gamma", updated: MIDNIGHT - 1 }),
  ], projects, NOW);
  expect(rows.map(r => r.project.id)).toEqual(projects.map(p => p.id));
  expect(rows[3]).toMatchObject({ working: 0, done: 0, failed: 0, latest: null });
});

it("keeps project controls and a draft in place across activity updates and midnight", () => {
  const p = props([thread("1"), thread("2", { project: "beta", updated: NOW - 5000 })]);
  const { rerender } = render(<HomeView {...p} />);
  const alpha = screen.getByRole("article", { name: "Project Alpha" });
  const beta = screen.getByRole("article", { name: "Project Beta" });
  const tiles = alpha.parentElement!.parentElement!;
  fireEvent.click(within(alpha).getByRole("button", { name: "New thread in Alpha" }));
  setDraft(newThreadDraftKey("alpha"), "My draft");
  for (const now of [NOW + 2000, MIDNIGHT + 86_400_000]) {
    rerender(<HomeView {...p} now={now} sessions={[...p.sessions, thread("3", { project: "beta", status: "running", updated: now })]} />);
    expect(Array.from(tiles.children).map(card => card.querySelector("article"))).toEqual([alpha, beta]);
    expect(getDraft(newThreadDraftKey("alpha"))).toBe("My draft");
    expect(within(beta).queryByLabelText("1 working")).toBeNull();
  }
});

it("does not render a counters row or project colour square on project cards", () => {
  render(<HomeView {...props([
    thread("1", { status: "running" }),
    thread("2", { status: "starting" }),
    thread("3", { status: "done" }),
    thread("4", { status: "done", updated: MIDNIGHT - 5000 }),
    thread("5", { status: "running", pending }),
  ])} />);
  const tile = within(screen.getByRole("article", { name: "Project Alpha" }));
  expect(tile.queryByLabelText("2 working")).toBeNull();
  expect(document.querySelector(".home-counts, .home-tile .home-project-dot")).toBeNull();
  const actions = screen.getByRole("button", { name: "New thread in Alpha" }).parentElement!;
  expect(actions.querySelector("button")?.getAttribute("aria-label")).toBe("New thread in Alpha");
  expect(screen.getByRole("article", { name: "Project Beta" })).toBeTruthy();
});

it("hides the per-project mic when dictation is disabled", () => {
  render(<HomeView {...props([thread("1")])} />);
  expect(screen.queryByRole("button", { name: "Dictate" })).toBeNull();
});

it("creates a thread in the tile's project from a dictated transcript", async () => {
  mic.ready = true;
  const p = props([thread("1"), thread("2", { project: "beta" })]);
  render(<HomeView {...p} />);
  fireEvent.click(within(screen.getByRole("article", { name: "Project Beta" })).getByRole("button", { name: "Dictate" }));
  await waitFor(() => expect(p.onCreateThread).toHaveBeenCalledWith("beta", "ship it"));
});

it("shows a visible error when creating the dictated thread fails", async () => {
  mic.ready = true;
  const p = props([thread("1")]);
  p.onCreateThread.mockRejectedValueOnce(new Error("no account"));
  render(<HomeView {...p} />);
  fireEvent.click(within(screen.getByRole("article", { name: "Project Alpha" })).getByRole("button", { name: "Dictate" }));
  expect((await screen.findByRole("alert")).textContent).toContain("no account");
});



it("the card camera opens Record Entire Screen / Zone / App and starts a show and tell for that project", async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const spy = vi.spyOn(showAndTell, "start").mockResolvedValue(undefined as never);
  render(<HomeView {...props([thread("1")])} native />);
  fireEvent.keyDown(within(screen.getByRole("article", { name: "Project Beta" })).getByRole("button", { name: "Show and tell for Beta" }), { key: "ArrowDown" });
  expect((await screen.findAllByRole("menuitem")).map(i => i.querySelector("strong")?.textContent)).toEqual(["Record Entire Screen", "Record Zone", "Record App"]);
  await userEvent.click(screen.getByRole("menuitem", { name: /Record App/ }));
  expect(spy).toHaveBeenCalledExactlyOnceWith({ project: "beta" }, "app");
});

it("the card camera is absent on a native non-macOS platform", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  render(<HomeView {...props([thread("1")])} native />);
  expect(screen.queryByRole("button", { name: "Show and tell for Alpha" })).toBeNull();
});

it("the card camera is absent outside the native app and disabled when a thread cannot be created", () => {
  const { rerender } = render(<HomeView {...props([thread("1")])} />);
  expect(screen.queryByRole("button", { name: "Show and tell for Alpha" })).toBeNull();
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  rerender(<HomeView {...props([thread("1")])} native canCreate={false} />);
  expect((screen.getByRole("button", { name: "Show and tell for Alpha" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps launch details off the card when either action is pressed", () => {
  mic.ready = true;
  render(<HomeView {...props([thread("1")])} />);
  const card = within(screen.getByRole("article", { name: "Project Alpha" }));
  for (const name of ["New thread in Alpha", "Dictate"]) {
    fireEvent.pointerDown(card.getByRole("button", { name }));
    expect(card.queryByText(/Claude · Main/)).toBeNull();
  }
});





it("resolveHomeLaunch picks the project's fixed account and reports missing ones", () => {
  const other: Account = { id: "b", name: "Work", provider: "codex", color: "#000" };
  const fixed = { ...project("alpha", "Alpha"), policy: "fixed" as const, account: "b" };
  const plan = resolveHomeLaunch(db({ accounts: [account, other], projects: [fixed], preferences: { new_thread_policy: "project", last_selected: "a" } }), "alpha", "ask");
  expect(plan).toMatchObject({ ok: true, account: "b", provider: "codex", permission_mode: "ask", model: null, label: "Codex · Work · default model · default effort" });
  expect(resolveHomeLaunch(db({ accounts: [] }), "alpha", "ask")).toMatchObject({ ok: false });
  expect(resolveHomeLaunch(db(), "nope", "ask")).toMatchObject({ ok: false });
});

it("changes the single shared Home model under Projects", () => {
  const onHomeSelection = vi.fn();
  render(<HomeView {...props([thread("1")])} homeSelections={{ a: { model: "opus", effort: "default" } }} onHomeSelection={onHomeSelection} />);
  const header = screen.getByRole("group", { name: "Dashboard task agent" });
  expect(within(header).getByRole("button", { name: "Assistant and difficulty" }).textContent).toContain("Opus");
  chooseDashboard("Difficulty", "Fast");
  expect(onHomeSelection).toHaveBeenCalledWith("a", { model: "freddai-level:fast", effort: "default" });
});







it('keeps Commander out of ordinary project cards', () => {
  const p = props([]), open = vi.fn();
  p.projects = [{ ...p.projects[0], id: 'chief', name: 'Ada', kind: 'commander' }, ...p.projects];
  render(<HomeView {...p} commander={{ onOpen: open, onSend: vi.fn(async () => {}) }} />);
  expect(screen.queryByRole('article', { name: 'Project Ada' })).toBeNull();
  expect(screen.queryByRole('button', { name: "Boss's office · Ada" })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Open .+'s work/ }));
  expect(screen.getByRole('dialog')).toBeTruthy();
});


it("shows at most three recent live project threads and opens the chosen thread", () => {
  const p = props([
    thread("old", { updated: NOW - 9000 }),
    thread("second", { updated: NOW - 2000 }),
    thread("latest", { updated: NOW, status: "running" }),
    thread("third", { updated: NOW - 3000 }),
    thread("archived", { updated: NOW + 1, archived: true }),
    thread("deleted", { updated: NOW + 2, deleted_at: NOW }),
    thread("other", { project: "beta" }),
  ]);
  render(<HomeView {...p} />);
  const recent = within(screen.getByRole("list", { name: "Recent threads in Alpha" }));
  expect(recent.getAllByRole("button").map(button => button.textContent)).toEqual(["Title latest", "Title second", "Title third"]);
  fireEvent.click(recent.getAllByRole("button")[1]);
  expect(p.onOpenThread).toHaveBeenCalledWith("second");
});

it("dashboard project cards pin and unpin a thread without opening it", () => {
  const onTogglePin = vi.fn();
  const p = props([thread("one", { updated: NOW, pinned: true }), thread("two", { updated: NOW - 1000 })]);
  render(<HomeView {...p} onTogglePin={onTogglePin} />);
  const recent = within(screen.getByRole("list", { name: "Recent threads in Alpha" }));
  fireEvent.click(recent.getByRole("button", { name: "Unpin thread" }));
  fireEvent.click(recent.getByRole("button", { name: "Pin thread" }));
  expect(onTogglePin.mock.calls).toEqual([["one", false], ["two", true]]);
  expect(p.onOpenThread).not.toHaveBeenCalled();
});

it("lets the dashboard choose a connected provider and shows that account's model", () => {
  const onHomeAccount = vi.fn(), onHomeSelection = vi.fn();
  const p = props([]);
  const accounts: Account[] = [account, { ...account, id: "b", name: "Coding", provider: "codex" }];
  const view = render(<HomeView {...p} accounts={accounts} homeAccount="" onHomeAccount={onHomeAccount} onHomeSelection={onHomeSelection} />);
  chooseDashboard("Agent provider for dashboard threads", "Codex · Coding");
  expect(onHomeAccount).toHaveBeenCalledWith("b");
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  view.rerender(<HomeView {...p} accounts={accounts} homeAccount="b" onHomeAccount={onHomeAccount} onHomeSelection={onHomeSelection} homeSelections={{ b: { model: "chosen-codex-model", effort: "default" } }} />);
  expect(screen.getByRole("button", { name: "Assistant and difficulty" }).textContent).toContain("Chosen-codex-model");
  expect(screen.queryByLabelText("Custom model ID")).toBeNull();

  chooseDashboard("Agent provider for dashboard threads", "Automatic");
  expect(onHomeAccount).toHaveBeenLastCalledWith("");
});

it("updates recent thread status with the shared sidebar status and read cursors", () => {
  const p = props([thread("live", { status: "starting", updated: NOW })]);
  const { rerender } = render(<HomeView {...p} />);
  const recent = () => within(screen.getByRole("list", { name: "Recent threads in Alpha" }));
  expect(recent().getByRole("img", { name: "Starting" }).className).toContain("state-In-progress");
  const completed = { ...p, sessions: [thread("live", { status: "done", updated: NOW })] };
  rerender(<HomeView {...completed} />);
  expect(recent().getByRole("img", { name: "Unread reply" }).className).toContain("state-Unread");
  rerender(<HomeView {...completed} read={{ live: NOW }} />);
  // Still celebrating the completion, so the dot stays labelled (it is invisible once the burst ends).
  expect(recent().getByRole("img", { name: "Completed" }).className).toContain("state-Done");
});

it('displays the last-selected integration while keeping automatic dashboard selection', () => {
  const accounts = [{ ...account, id: 'other', name: 'Other' }, account, { ...account, id: 'rs', name: 'RS', provider: 'codex' as const }];
  // The picker identifies the Claude account. Only Main has Smart saved.
  const homeSelections = { a: { model: 'freddai-level:smart', effort: 'default' } };
  const onHomeAccount = vi.fn();
  const preferences = { new_thread_policy: 'last_selected', last_selected: 'rs' };
  const resolveLaunch = (id: string) => resolveHomeLaunch(db({ accounts, preferences }), id, 'bypass');
  const p = { ...props([]), accounts, resolveLaunch, onHomeAccount, homeSelections };
  const view = render(<HomeView {...p} />);
  expect(screen.getByRole('button', { name: 'Assistant and difficulty' }).textContent).toContain('Codex · RS');
  preferences.last_selected = 'a';
  view.rerender(<HomeView {...p} />);
  expect(screen.getByRole('button', { name: 'Assistant and difficulty' }).textContent).toBe('Claude · Main · Smart');
  expect(onHomeAccount).not.toHaveBeenCalled();
});

it('groups dashboard projects by workspace with shared memberships and unassigned projects', () => {
  const p = props([], [project('alpha', 'Alpha'), project('beta', 'Beta'), project('other', 'Other')]);
  render(<HomeView {...p} workspaces={[
    { id: 'work', name: 'Work', color: '#888', projects: ['beta', 'alpha'] },
    { id: 'empty', name: 'Empty workspace', color: '#888', projects: ['missing'] },
    { id: 'personal', name: 'Personal', color: '#888', projects: ['alpha'] },
  ]} />);
  expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['Work', 'Personal', 'Other projects']);
  expect(within(screen.getByRole('region', { name: 'Work' })).getAllByRole('article').map(a => a.getAttribute('aria-label'))).toEqual(['Project Alpha', 'Project Beta']);
  expect(within(screen.getByRole('region', { name: 'Personal' })).getByRole('article', { name: 'Project Alpha' })).toBeTruthy();
  expect(within(screen.getByRole('region', { name: 'Other projects' })).getByRole('article', { name: 'Project Other' })).toBeTruthy();
  expect(screen.queryByText('Empty workspace')).toBeNull();
});

it("shows a Sending row for an in-flight launch and drops it once the real thread arrives", () => {
  const launch = [{ id: "req", project: "alpha", title: "Fix the build", threadId: "new1" }];
  const p = props([thread("1")]);
  const { rerender } = render(<HomeView {...p} pendingLaunches={[{ ...launch[0], threadId: undefined }]} />);
  const alpha = screen.getByRole("article", { name: "Project Alpha" });
  expect(within(alpha).getByRole("button", { name: /Fix the build/ })).toBeTruthy();
  expect(within(alpha).getByRole("img", { name: "Sending…" })).toBeTruthy();
  expect(within(alpha).getByText("Alpha")).toBeTruthy();
  rerender(<HomeView {...p} pendingLaunches={launch} sessions={[thread("1"), thread("new1", { title: "Fix the build", status: "running", updated: NOW })]} />);
  expect(within(alpha).getAllByText("Fix the build")).toHaveLength(1);
  expect(within(alpha).queryByRole("img", { name: "Sending…" })).toBeNull();
});

it("labels sending and queued statuses", async () => {
  const { labelStatus } = await import("./ThreadStatus");
  expect(labelStatus("sending")).toBe("Sending…");
  expect(labelStatus("queued")).toBe("Queued");
});

it("opens a project sheet from the name, shows threads latest first, a thread inside the sheet, and keeps Home mounted", () => {
  const p = props([thread("old", { title: "Old one", updated: NOW - 9000 }), thread("new", { title: "New one", updated: NOW - 1000 }), thread("other", { project: "beta", title: "Beta one" })]);
  const renderThread = vi.fn((id: string) => <div data-testid="convo">conversation {id}</div>);
  render(<HomeView {...p} renderThread={renderThread} />);
  const home = screen.getByRole("region", { name: "Home" });
  const tile = screen.getByRole("article", { name: "Project Alpha" });
  fireEvent.click(screen.getByRole("button", { name: "Show threads in Alpha" }));
  const list = within(screen.getByRole("dialog")).getByRole("list", { name: "Threads in Alpha" });
  expect(within(list).getAllByRole("button").map(b => b.textContent)).toEqual([expect.stringContaining("New one"), expect.stringContaining("Old one")]);
  expect(p.onOpenThread).not.toHaveBeenCalled();
  fireEvent.click(within(list).getByRole("button", { name: /Old one/ }));
  expect(screen.getByTestId("convo").textContent).toBe("conversation old");
  expect(p.onOpenThread).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Back to threads" }));
  expect(screen.queryByTestId("convo")).toBeNull();
  expect(screen.getByRole("list", { name: "Threads in Alpha" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("region", { name: "Home" })).toBe(home);
  expect(screen.getByRole("article", { name: "Project Alpha" })).toBe(tile);
});

it("reports the thread shown inside the project sheet so its transcript is loaded", () => {
  const p = props([thread("old", { title: "Old one", updated: NOW - 9000 })]);
  const onWatchThreads = vi.fn();
  render(<HomeView {...p} renderThread={id => <div data-testid="convo">conversation {id}</div>} onWatchThreads={onWatchThreads} />);
  fireEvent.click(screen.getByRole("button", { name: "Show threads in Alpha" }));
  fireEvent.click(within(screen.getByRole("list", { name: "Threads in Alpha" })).getByRole("button", { name: /Old one/ }));
  expect(onWatchThreads).toHaveBeenLastCalledWith(["old"]);
  fireEvent.click(screen.getByRole("button", { name: "Back to threads" }));
  expect(onWatchThreads).toHaveBeenLastCalledWith([]);
});

describe("project panel", () => {
  const setup = (extra: object = {}) => {
    const p = props([thread("a", { title: "Alpha thread", updated: NOW - 1000 })]);
    const renderThread = (id: string) => <div data-testid="convo">conversation {id}<textarea aria-label="Reply" /></div>;
    const onNewThread = vi.fn();
    const utils = render(<HomeView {...p} renderThread={renderThread} onNewThread={onNewThread} {...extra} />);
    return { p, onNewThread, ...utils, home: screen.getByRole("region", { name: "Home" }) };
  };
  const esc = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

  it("opens the sheet from a tile click with sidebar-style thread rows", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Show threads in Alpha" }));
    const row = within(screen.getByRole("list", { name: "Threads in Alpha" })).getByRole("button", { name: /Alpha thread/ });
    expect(row.className).toContain("task-row");
    expect(row.className).toContain("compact-session");
    expect(row.querySelector(".session-title")?.textContent).toBe("Alpha thread");
  });

  it("opens a thread in the panel without leaving the dashboard, with a full-page action", () => {
    const { p, home } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Show threads in Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: /Alpha thread/ }));
    expect(screen.getByTestId("convo").textContent).toContain("conversation a");
    expect(p.onOpenThread).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Home", hidden: true })).toBe(home);
    fireEvent.click(screen.getByRole("button", { name: /Open full page/ }));
    expect(p.onOpenThread).toHaveBeenCalledWith("a");
  });



  it("Escape steps back from thread to list, then closes, leaving the dashboard mounted", () => {
    const { home } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Show threads in Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: /Alpha thread/ }));
    esc();
    expect(screen.queryByTestId("convo")).toBeNull();
    expect(screen.getByRole("list", { name: "Threads in Alpha" })).toBeTruthy();
    esc();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("region", { name: "Home" })).toBe(home);
  });



  it("does not close the panel while an inner listbox popup is open", () => {
    setup({ renderThread: () => <div><ul role="listbox" aria-label="Slash commands"><li role="option" aria-selected>/x</li></ul></div> });
    fireEvent.click(screen.getByRole("button", { name: "Show threads in Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: /Alpha thread/ }));
    esc();
    expect(screen.getByRole("listbox", { name: "Slash commands" })).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

it("shows an empty project sheet with a New thread action", () => {
  const onNewThread = vi.fn();
  render(<HomeView {...props([])} onNewThread={onNewThread} renderThread={() => null} />);
  fireEvent.click(screen.getByRole("button", { name: "Show threads in Beta" }));
  expect(screen.getByText("No threads yet")).toBeTruthy();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "New thread" }));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(onNewThread).toHaveBeenCalledWith("beta");
});

/** The view-options menu lives in the titlebar; render it beside the dashboard, wired to the same shared stores. */
const withControls = (p: { projects: { dashboard_hidden?: boolean }[]; onAddProject: () => void }) => <><HomeTitlebarControls hiddenCount={p.projects.filter(x => x.dashboard_hidden).length} onAddProject={p.onAddProject} /><HomeView {...(p as unknown as ComponentProps<typeof HomeView>)} /></>;
const openViewMenu = () => fireEvent.pointerDown(screen.getByRole("button", { name: "View options" }), { button: 0, ctrlKey: false });
const closeViewMenu = () => fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
const toggleHiddenViaMenu = () => { openViewMenu(); fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Show hidden projects/ })); closeViewMenu(); };

describe("manual project visibility", () => {
  const mixed = () => ({ ...props([thread("old", { updated: NOW - 30 * 86400000 })], [project("alpha", "Alpha"), { ...project("beta", "Beta"), dashboard_hidden: true }]), schedules: [] });
  const names = () => screen.queryAllByRole("article").map(n => n.getAttribute("aria-label"));
  it("keeps old projects visible and manually hidden projects absent, even with active work", () => {
    render(<HomeView {...mixed()} sessions={[thread("working", { project: "beta", status: "running" })]} />);
    expect(names()).toEqual(["Project Alpha"]);
  });
  it("reveals hidden projects from the titlebar View options menu and keeps the choice on return", () => {
    const { unmount } = render(withControls(mixed()));
    const toggle = screen.getByRole("button", { name: "View options" });
    expect(toggle.textContent).toBe("");
    toggleHiddenViaMenu();
    expect(names()).toEqual(["Project Alpha", "Project Beta"]);
    openViewMenu();
    expect(screen.getByRole("menuitemcheckbox", { name: /Show hidden projects/ }).getAttribute("aria-checked")).toBe("true");
    closeViewMenu();
    unmount(); render(withControls(mixed()));
    expect(names()).toEqual(["Project Alpha", "Project Beta"]);
  });
  it("opens project options from the kebab and routes Project settings", () => {
    const onOpenProjectSettings = vi.fn();
    render(<HomeView {...mixed()} onSetProjectHidden={vi.fn()} onOpenProjectSettings={onOpenProjectSettings} />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Alpha" }), { button: 0, ctrlKey: false });
    expect(screen.getByRole("menuitem", { name: "Hide project" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Project settings…" }));
    expect(onOpenProjectSettings).toHaveBeenCalledWith("alpha");
  });
  it("right-clicking a thread row opens the thread menu, not the project menu", () => {
    const onRename = vi.fn();
    const m = mixed();
    render(<HomeView {...m} onSetProjectHidden={vi.fn()} threadMenu={id => <ContextMenuItem onSelect={() => onRename(id)}>Rename…</ContextMenuItem>} />);
    const card = screen.getByRole("article", { name: "Project Alpha" });
    fireEvent.contextMenu(card.querySelector(".home-recent-open")!);
    expect(screen.queryByRole("menuitem", { name: "Hide project" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
    expect(onRename).toHaveBeenCalledTimes(1);
  });
  it("saves Hide from a card context menu and offers Unhide beneath the threads", () => {
    const onSetProjectHidden = vi.fn();
    render(<><HomeTitlebarControls hiddenCount={1} onAddProject={vi.fn()} /><HomeView {...mixed()} onSetProjectHidden={onSetProjectHidden} /></>);
    fireEvent.contextMenu(screen.getByRole("article", { name: "Project Alpha" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide project" }));
    expect(onSetProjectHidden).toHaveBeenCalledWith("alpha", true);
    toggleHiddenViaMenu();
    fireEvent.click(within(screen.getByRole("article", { name: "Project Beta" })).getByRole("button", { name: "Unhide" }));
    expect(onSetProjectHidden).toHaveBeenCalledWith("beta", false);
  });
  it("offers Pin project / Unpin project above Hide and calls onSetProjectPinned", () => {
    const onSetProjectPinned = vi.fn();
    const { unmount } = render(<HomeView {...mixed()} onSetProjectHidden={vi.fn()} onSetProjectPinned={onSetProjectPinned} />);
    fireEvent.contextMenu(screen.getByRole("article", { name: "Project Alpha" }));
    const items = screen.getAllByRole("menuitem").map(i => i.textContent);
    expect(items.indexOf("Pin project")).toBe(items.indexOf("Hide project") - 1);
    fireEvent.click(screen.getByRole("menuitem", { name: "Pin project" }));
    expect(onSetProjectPinned).toHaveBeenCalledWith("alpha", true);
    unmount();
    const m = mixed(); m.projects = m.projects.map(p => p.id === "alpha" ? { ...p, dashboard_pinned: true } : p);
    render(<HomeView {...m} onSetProjectPinned={onSetProjectPinned} />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Alpha" }), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitem", { name: "Unpin project" }));
    expect(onSetProjectPinned).toHaveBeenCalledWith("alpha", false);
  });
  it("shows pinned projects once in a Pinned group above workspaces, without workspace actions", () => {
    const p = props([], [project("alpha", "Alpha"), { ...project("beta", "Beta"), dashboard_pinned: true }, project("gamma", "Gamma")]);
    render(<HomeView {...p} workspaces={[{ id: "work", name: "Work", color: "#888", projects: ["alpha", "beta"] }]} onMoveProjectToWorkspace={vi.fn()} onSetProjectPinned={vi.fn()} />);
    expect(screen.getAllByRole("heading", { level: 3 }).map(h => h.textContent)).toEqual(["Pinned", "Work", "Other projects"]);
    expect(within(screen.getByRole("region", { name: "Pinned" })).getAllByRole("article").map(a => a.getAttribute("aria-label"))).toEqual(["Project Beta"]);
    expect(screen.getAllByRole("article", { name: "Project Beta" })).toHaveLength(1);
    fireEvent.contextMenu(screen.getByRole("article", { name: "Project Beta" }));
    expect(screen.queryByRole("menuitem", { name: "Remove from workspace" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Move to workspace" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Unpin project" })).toBeTruthy();
  });
});

it('routes every project plus to the host composer without adding a local message form', () => {
  const p = props([]);
  render(<HomeView {...p} renderThread={() => null} />);
  for (const name of ['Alpha', 'Beta']) fireEvent.click(screen.getByRole('button', { name: 'New thread in ' + name }));
  expect(p.onNewThread.mock.calls).toEqual([['alpha'], ['beta']]);
  expect(p.onCreateThread).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it("offers workspace actions for the card's own workspace section, including an existing destination", () => {
  const move = vi.fn();
  const workspaces = [
    { id: "w1", name: "Work", color: "#111", projects: ["alpha"] },
    { id: "w2", name: "Play", color: "#222", projects: ["beta"] },
  ];
  render(<HomeView {...props([])} workspaces={workspaces} onMoveProjectToWorkspace={move} />);
  fireEvent.contextMenu(within(screen.getByRole("region", { name: "Work" })).getByRole("article", { name: "Project Alpha" }));
  openMove();
  fireEvent.click(screen.getByRole("menuitem", { name: "Play" }));
  expect(move).toHaveBeenLastCalledWith("alpha", "w2", undefined, "w1");
  move.mockClear();
  fireEvent.contextMenu(within(screen.getByRole("region", { name: "Work" })).getByRole("article", { name: "Project Alpha" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(screen.getByText("Remove Alpha from Work?")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(move).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.contextMenu(within(screen.getByRole("region", { name: "Work" })).getByRole("article", { name: "Project Alpha" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove from workspace" }));
  expect(move).toHaveBeenLastCalledWith("alpha", null, undefined, "w1");
});

it("gives a project in two workspaces the source of the group each card is rendered in", () => {
  const move = vi.fn();
  const workspaces = [
    { id: "w1", name: "Work", color: "#111", projects: ["alpha"] },
    { id: "w2", name: "Play", color: "#222", projects: ["alpha", "beta"] },
  ];
  render(<HomeView {...props([])} workspaces={workspaces} onMoveProjectToWorkspace={move} />);
  fireEvent.contextMenu(within(screen.getByRole("region", { name: "Work" })).getByRole("article", { name: "Project Alpha" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace" }));
  expect(screen.getByText("Remove Alpha from Work?")).toBeTruthy();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove from workspace" }));
  expect(move).toHaveBeenLastCalledWith("alpha", null, undefined, "w1");
  fireEvent.contextMenu(within(screen.getByRole("region", { name: "Play" })).getByRole("article", { name: "Project Alpha" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove from workspace" }));
  expect(screen.getByText("Remove Alpha from Play?")).toBeTruthy();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove from workspace" }));
  expect(move).toHaveBeenLastCalledWith("alpha", null, undefined, "w2");
});

it('disables every project plus when canCreate is false and re-enables it when true', () => {
  const p = props([]);
  const { rerender } = render(<HomeView {...p} canCreate={false} />);
  for (const name of ['Alpha', 'Beta']) expect((screen.getByRole('button', { name: 'New thread in ' + name }) as HTMLButtonElement).disabled).toBe(true);
  rerender(<HomeView {...p} canCreate={true} />);
  for (const name of ['Alpha', 'Beta']) expect((screen.getByRole('button', { name: 'New thread in ' + name }) as HTMLButtonElement).disabled).toBe(false);
});

describe("recent threads per project", () => {
  const many = Array.from({ length: 12 }, (_, i) => thread(`t${i}`, { updated: NOW - i * 1000 }));
  const alpha = () => [project("alpha", "Alpha")];
  it("homeProjects honours the limit and keeps latest when it is 0", () => {
    expect(homeProjects(many, alpha(), NOW)[0].recent.map(t => t.id)).toEqual(["t0", "t1", "t2"]);
    const none = homeProjects(many, alpha(), NOW, [], 0)[0];
    expect(none.recent).toEqual([]);
    expect(none.latest).toBe("t0");
    expect(homeProjects(many, alpha(), NOW, [], 10)[0].recent.map(t => t.id)).toEqual(many.slice(0, 10).map(t => t.id));
  });
  it("renders one View options button and a threads-per-project segment defaulting to 3", () => {
    const p = props(many, alpha());
    render(withControls(p));
    expect(screen.getByRole("button", { name: "View options" }).textContent).toBe("");
    expect(screen.queryByRole("combobox", { name: "Recent threads per project" })).toBeNull();
    expect(within(screen.getByRole("region", { name: "Projects" })).getAllByText(/^Title t\d+$/)).toHaveLength(3);
    openViewMenu();
    expect(screen.getByRole("menuitemradio", { name: "3", checked: true })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Add project" }));
    expect(p.onAddProject).toHaveBeenCalled();
  });
  it("uses the stored preference", () => {
    localStorage.setItem("freddai.home.recentThreads", "1");
    render(withControls(props(many, alpha())));
    expect(within(screen.getByRole("region", { name: "Projects" })).getAllByText(/^Title t\d+$/)).toHaveLength(1);
    openViewMenu();
    expect(within(screen.getByRole("group", { name: "Threads per project" })).getByRole("menuitemradio", { name: "1" }).getAttribute("aria-checked")).toBe("true");
  });
  it("applies the columns preference to the project grid and persists it", () => {
    render(withControls(props(many, alpha())));
    const grid = () => document.querySelector(".studio-grid") as HTMLElement;
    expect(grid().style.gridTemplateColumns).toBe("");
    openViewMenu();
    fireEvent.click(within(screen.getByRole("group", { name: "Columns" })).getByRole("menuitemradio", { name: "3" }));
    expect(grid().style.gridTemplateColumns).toContain("/ 3");
    expect(localStorage.getItem("freddai.home.columns")).toBe("3");
  });
});

describe("card menu git actions", () => {
  const git = (status: object) => ({ client: { status: vi.fn(async () => ({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, files: 0, ...status })) }, onShip: vi.fn(), onOpenHistory: vi.fn() });
  const openMenu = () => fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Alpha" }), { button: 0, ctrlKey: false });

  it("shows Git history and Commit & push with the change count and runs the sidebar handlers", async () => {
    const g = git({ files: 3, ahead: 2 });
    render(<HomeView {...props([])} native git={g} />);
    openMenu();
    const ship = await screen.findByRole("menuitem", { name: /Commit & push/ });
    await waitFor(() => expect(screen.getByRole("menuitem", { name: /Commit & push/ }).getAttribute("aria-disabled")).toBeNull());
    expect(within(ship).getByText("5")).toBeTruthy();
    expect(ship.querySelector(".home-menu-badge")?.getAttribute("aria-label")).toBe("3 files changed · 2 commits to push");
    fireEvent.click(ship);
    expect(g.onShip).toHaveBeenCalledWith("alpha");
  });

  it("disables Commit & push when everything is pushed and opens history", async () => {
    const g = git({});
    render(<HomeView {...props([])} native git={g} />);
    openMenu();
    await waitFor(() => expect(g.client.status).toHaveBeenCalledWith("/p/alpha"));
    expect((await screen.findByRole("menuitem", { name: /Commit & push/ })).getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(screen.getByRole("menuitem", { name: /Git history/ }));
    expect(g.onOpenHistory).toHaveBeenCalledWith("alpha");
  });
});

function openMove() {
  const t = screen.getByRole("menuitem", { name: "Move to workspace" });
  fireEvent.keyDown(t, { key: "ArrowRight" });
}
