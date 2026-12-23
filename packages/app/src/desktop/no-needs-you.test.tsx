import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommanderState, Proposal, Todo } from "./commander/api";
import type { Account, Message, Project, Session } from "./types";

// Fixtures only. The "whole UI" has no aggregated approval/review backlog: no tray, tab, panel, count, badge or "needs you" wording anywhere.
// What stays: one inline Yes/No card at the end of the conversation that asked, and per-thread status for the threads themselves.

const api = vi.hoisted(() => ({
  state: vi.fn(), todos: vi.fn(), todoSave: vi.fn(), notes: vi.fn(), noteRead: vi.fn(), noteWrite: vi.fn(), noteDelete: vi.fn(), proposals: vi.fn(), proposalRespond: vi.fn(),
  memory: vi.fn(), activity: vi.fn(), getCommanderSettings: vi.fn(), managerEnsure: vi.fn(), objectiveSet: vi.fn(), procedures: vi.fn(), profile: vi.fn(), settings: vi.fn(),
}));
vi.mock("./commander/api", async importOriginal => ({ ...(await importOriginal<typeof import("./commander/api")>()), commanderApi: new Proxy(api, { get: (t, k: string) => t[k as keyof typeof t] ?? vi.fn(async () => []) }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ date: "", summary: null, running: false, error: null, threads: 0 })) }));
vi.mock("./commander/SpeechSettings", () => ({ SpeechSettings: () => null }));
vi.mock("./Dormouse", () => ({ Dormouse: () => <div /> }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
vi.mock("./voice", () => ({ useVoice: () => ({ status: { ready: true }, phase: "idle" }) }));
HTMLElement.prototype.scrollIntoView ??= () => {};

import { HomeView } from "./HomeView";
import { ProjectTile } from "./ProjectTile";
import { resolveHomeLaunch } from "./home-launch";
import { resetDrafts } from "./drafts";
import { CommanderCluster } from "./commander/CommanderCluster";
import { CommanderView } from "./commander/CommanderView";
import { toolsTabsFor } from "./commander/CommanderTools";
import { CommanderTrailingContext } from "./commander/TrailingContext";
import { ProjectThreads } from "./commander/ProjectThreads";
import { ThreadTranscript } from "../conversation/ThreadTranscript";
import { LAST_VISIT_KEY } from "./commander/away";
import { resetCommanderStore } from "./commander/useCommander";
import { Office } from "../office/index";
import { Office7 } from "../office7/Office7";

const HOUR = 3_600_000;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const alpha: Project = { id: "alpha", name: "Alpha", path: "/p/alpha", color: "#888", policy: "inherit", account: null, last: null };
const beta: Project = { id: "beta", name: "Beta", path: "/p/beta", color: "#468", policy: "inherit", account: null, last: null };
const chiefProject = { id: "cmd", name: "Commander", path: "/c", color: "#888", policy: "inherit", account: null, last: null, kind: "commander" } as Project;
const managerProject = { id: "mgr-alpha", name: "Alpha manager", path: "/m", color: "#888", policy: "inherit", account: null, last: null, kind: "manager", manages: "alpha" } as Project;
const projects = [alpha, beta];

const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Thread ${id}`, project: "alpha", account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null, ...over } as Session);
const pending = { id: 1, request_id: "r1", kind: "permission", tool: "Bash" } as never;
/** Two threads waiting on an ordinary permission prompt, plus running and done ones. */
const sessions: Session[] = [
  thread("wait-1", { title: "Waits for a permission", status: "waiting", pending }),
  thread("wait-2", { title: "Also asks first", project: "beta", status: "waiting", pending }),
  thread("run-1", { title: "Running job", status: "running" }), thread("run-2", { title: "Second running job", project: "beta", status: "running" }),
  thread("done-1", { title: "Finished one" }), thread("done-2", { title: "Finished two", project: "beta" }), thread("done-3", { title: "Finished three" }),
];
const WAITING_TITLES = ["Waits for a permission", "Also asks first"];

const proposal = (id: string, over: Partial<Proposal> = {}): Proposal => ({
  id, tool: "freddai_start_task", summary: `Start ${id}`, project: null, arguments: { prompt: "Review" }, status: "pending",
  result: null, error: null, thread: null, created_at: ago(HOUR), decided_at: null, caller_thread: "chief-main", ...over,
});
/** 1 fresh pending proposal for the chief thread + 43 declined. */
const proposals: Proposal[] = [proposal("fresh"), ...Array.from({ length: 43 }, (_, i) => proposal(`old-${i}`, { status: "declined", decided_at: ago(30 * HOUR + i * HOUR) }))];
/** 65 to-dos waiting for review, each on its own thread, plus 11 open and 14 in progress. */
const mkTodo = (id: string, i: number, status: Todo["status"]): Todo => ({
  id, title: `${status} todo ${i}`, description: "Fix it.", project: i % 2 ? "beta" : "alpha", owner: "thread", thread: `thread-${id}`, status, due: null, check_back_at: null,
  verification: [], completion_basis: null, completion_note: null, created_at: "2026-11-07T10:00:00Z", updated_at: new Date(NOW - i * 60000).toISOString(), history: [],
});
const todos: Todo[] = [
  ...Array.from({ length: 65 }, (_, i) => mkTodo(`review-${i}`, i, "needs_review")),
  ...Array.from({ length: 11 }, (_, i) => mkTodo(`open-${i}`, i, "open")),
  ...Array.from({ length: 14 }, (_, i) => mkTodo(`prog-${i}`, i, "in_progress")),
];
// A legacy host still reports its old backlog number; no surface may show it.
const chiefState = (over: Partial<CommanderState> = {}): CommanderState => ({
  project: { id: "cmd", name: "Commander", path: "/c", objective: null, account: null, model: null }, thread_id: "chief-main",
  status: { needs_you: 65, running: 2, done_today: 3 }, ...over,
});
const managerState = chiefState({ project: { id: "mgr-alpha", name: "Alpha manager", path: "/m", objective: null, account: null, model: null }, manages: "alpha", thread_id: "mgr-main" } as Partial<CommanderState>);

const MESSAGES = [{ id: "m1", role: "user", text: "do the thing", at: 1000, attachments: [] }, { id: "m2", role: "assistant", text: "last reply", at: 3000, attachments: [] }] as unknown as Message[];

beforeEach(() => {
  localStorage.clear(); resetCommanderStore();
  localStorage.setItem(LAST_VISIT_KEY, String(NOW - 3 * HOUR));
  api.state.mockResolvedValue(chiefState()); api.todos.mockResolvedValue(todos); api.proposals.mockResolvedValue(proposals);
  api.getCommanderSettings.mockResolvedValue({ autonomy: { mode: "propose", maxConcurrent: 2, dailyStartCap: 5, allowedProjectIds: [], reviewPolicy: "auto" }, heartbeat: { enabled: false, intervalMinutes: 60, activeStart: "08:00", activeEnd: "20:00" } });
  api.procedures.mockResolvedValue([]); api.profile.mockResolvedValue({}); api.settings.mockResolvedValue({});
  api.notes.mockResolvedValue([]); api.memory.mockResolvedValue([]); api.activity.mockResolvedValue([]);
  api.proposalRespond.mockResolvedValue(proposal("fresh", { status: "approved", decided_at: new Date().toISOString() }));
});
afterEach(() => { cleanup(); resetDrafts(); vi.clearAllMocks(); });

const TEXT_BAN = /needs? you|waiting on you/i;
/** What no screen may show: wording, the old attribute, or a number in a chief/project/manager attention badge. */
function expectNoNeedsYou() {
  expect(document.body.textContent).not.toMatch(TEXT_BAN);
  expect(document.querySelector("[data-needs]")).toBeNull();
  for (const el of document.querySelectorAll("[aria-label],[title]")) {
    expect(`${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`).not.toMatch(TEXT_BAN);
  }
  expect(document.querySelector(".commander-tools-badge, .project-attention, .commander-approvals")).toBeNull();
  expect(screen.queryByRole("heading", { name: /To review/i })).toBeNull();
  expect(screen.queryByRole("region", { name: /To review/i })).toBeNull();
}
const titlesInDom = () => document.body.textContent ?? "";

const homeProps = (over: Record<string, unknown> = {}): ComponentProps<typeof HomeView> => ({
  sessions, projects: [alpha, beta], accounts: [account], now: NOW, canCreate: true, native: true,
  onNewThread: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(), onOpenManager: vi.fn(), managerWaiting: () => true,
  resolveLaunch: vi.fn((id: string) => resolveHomeLaunch({ accounts: [account], projects, sessions: [], preferences: { last_selected: "a" } } as never, id, "bypass")),
  commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}) }, renderThread: (id: string) => <div data-testid="convo">{id}</div>, ...over,
}) as unknown as ComponentProps<typeof HomeView>;

it("Home overview: no per-project count badge, waiting threads are still listed", async () => {
  localStorage.setItem("freddai.home.studio.view", "overview");
  render(<HomeView {...homeProps()} />);
  await waitFor(() => expect(api.state).toHaveBeenCalled());
  expectNoNeedsYou();
  for (const t of WAITING_TITLES) expect(titlesInDom()).toContain(t);
});

it("Commander cluster pill shows only running and done, even when a legacy host still reports a backlog number", async () => {
  render(<CommanderCluster onOpen={vi.fn()} onSend={vi.fn(async () => {})} />);
  await waitFor(() => expect(document.querySelector(".commander-pill")?.textContent).toBe("2 running3 done"));
  expect(document.querySelector(".commander-pill [data-kind='needs']")).toBeNull();
  expectNoNeedsYou();
});

it("Project tile: a manager with a waiting thread shows one plain dot (tooltip, no number) in the Manager menu entry", async () => {
  render(<ProjectTile project={alpha} onOpenManager={vi.fn()} managerWaiting hasThreads={false} actions={null} recent={[]} onOpen={vi.fn()} onOpenThread={vi.fn()} onTogglePin={vi.fn()} /> as never);
  fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Alpha" }), { button: 0, ctrlKey: false });
  const item = await screen.findByRole("menuitem", { name: /Manager/ });
  const dot = item.querySelector(".home-menu-waiting") as HTMLElement;
  expect(dot.getAttribute("title")).toBe("A thread is waiting for an answer");
  expect(dot.textContent).toBe("");
  expect(item.textContent).toBe("Manager");
  expectNoNeedsYou();
});

it("Home by-project view: waiting threads stay in their project group, labelled Waiting for answer, no needs-you section", async () => {
  render(<HomeView {...homeProps()} />);
  await waitFor(() => expect(api.state).toHaveBeenCalled());
  expectNoNeedsYou();
  for (const t of WAITING_TITLES) expect(titlesInDom()).toContain(t);
});

const chiefView = (extra: Partial<ComponentProps<typeof CommanderView>> = {}) => render(<CommanderView projects={[chiefProject, alpha, beta]} threads={sessions} renderConversation={() =>
  <ThreadTranscript messages={MESSAGES}><CommanderTrailingContext.Consumer>{t => t}</CommanderTrailingContext.Consumer></ThreadTranscript>}
  onSelectThread={vi.fn()} onOpenThread={vi.fn()} onNewThread={vi.fn(async () => {})} {...extra} />);

it("Master Chief: exactly one inline Yes/No card, no panel/tray/count on any Tools tab, no proposalRespond until Yes is clicked", async () => {
  chiefView();
  const group = await screen.findByRole("group", { name: "Needs your answer" });
  expect(within(group).getAllByRole("article")).toHaveLength(1);
  expect(screen.getAllByRole("article", { name: /^Proposal:/ })).toHaveLength(1);
  expect(within(group).getAllByRole("button", { name: /^(Yes|No)/ })).toHaveLength(2);
  expect(screen.getByText("last reply").compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // The group's own accessible name is the single inline question; ignore it, the rest of the screen is clean.
  expect(document.body.textContent).not.toMatch(TEXT_BAN);
  expect(document.querySelector("[data-needs]")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Tools" }));
  const dialog = await screen.findByRole("dialog", { name: "Commander tools" });
  for (const tab of toolsTabsFor({ kind: "commander" } as never)) {
    fireEvent.click(within(dialog).getByRole("tab", { name: tab.label }));
    await waitFor(() => expect(within(dialog).getByRole("tab", { name: tab.label }).getAttribute("aria-selected")).toBe("true"));
    expect(document.body.textContent).not.toMatch(TEXT_BAN);
    expect(document.querySelector("[data-needs]")).toBeNull();
    expect(screen.queryByRole("heading", { name: /To review/i })).toBeNull();
    expect(screen.queryByRole("region", { name: /To review/i })).toBeNull();
    expect(document.querySelector(".commander-tools-badge, .project-attention, .commander-approvals")).toBeNull();
    expect(within(dialog).queryByRole("article", { name: /^Proposal:/ })).toBeNull();
    expect(within(dialog).getAllByRole("tab").every(t => !t.querySelector("b, sup, [data-count]"))).toBe(true);
  }
  expect(api.proposalRespond).not.toHaveBeenCalled();

  // Board: In progress = 14 to-dos + the 2 running threads; Next counts only the 11 open to-dos; the 65 review to-dos are headingless "Not reviewed" rows after the last section.
  fireEvent.click(within(dialog).getByRole("tab", { name: "Board" }));
  const next = await within(dialog).findByRole("region", { name: "Next" });
  expect(within(next).getByRole("heading").textContent).toBe("Next11");
  expect(within(dialog).getByRole("region", { name: "In progress" }).querySelector("h3")?.textContent).toBe("In progress16");
  const reviewRows = dialog.querySelector(".chief-review-rows") as HTMLElement;
  expect(within(reviewRows).getAllByText("Not reviewed")).toHaveLength(65);
  expect(within(reviewRows).getAllByRole("button", { name: "Mark done" })).toHaveLength(65);
  expect(within(reviewRows).getAllByRole("button", { name: "Dismiss" })).toHaveLength(65);
  expect(within(reviewRows).getAllByRole("button", { name: /^Open thread:/ })).toHaveLength(65);
  expect(next.compareDocumentPosition(reviewRows) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(next).queryByText("Not reviewed")).toBeNull();
  expect(document.body.textContent).not.toMatch(TEXT_BAN);
  expect(api.proposalRespond).not.toHaveBeenCalled();

  // Confirmation still works: close the tools, then Yes answers once.
  fireEvent.click(screen.getByRole("button", { name: "Close tools" }));
  expect(await screen.findAllByRole("article", { name: /^Proposal:/ })).toHaveLength(1);
  fireEvent.click(within(screen.getByRole("group", { name: "Needs your answer" })).getByRole("button", { name: /^Yes/ }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledTimes(1));
  expect(api.proposalRespond).toHaveBeenCalledWith("fresh", true, undefined);
});

it("Manager view and board: no panel, count or wording; waiting threads are in its Threads tab", async () => {
  api.state.mockResolvedValue(managerState);
  localStorage.setItem("freddai.commander.tools.manager", JSON.stringify({ open: true, tab: "board" }));
  const scope = { kind: "manager", projectId: "alpha", projectName: "Alpha", projectColor: "#3b82f6" } as const;
  render(<CommanderView scope={scope} projects={[chiefProject, managerProject, alpha, beta]} threads={sessions} allProjects={[chiefProject, managerProject, alpha, beta]} renderConversation={() => null}
    onSelectThread={vi.fn()} onOpenThread={vi.fn()} onNewThread={vi.fn(async () => {})} />);
  const dialog = await screen.findByRole("dialog", { name: "Manager tools" });
  await within(dialog).findByRole("region", { name: "Next" });
  expectNoNeedsYou();
  fireEvent.click(within(dialog).getByRole("tab", { name: "Threads" }));
  const list = await within(dialog).findByRole("list", { name: "Threads in Alpha" });
  expect(within(list).getByText("Waits for a permission")).toBeTruthy();
  expect(within(list).getByText("Waiting for answer")).toBeTruthy();
  expectNoNeedsYou();
});

it("Project thread list: waiting threads are ordinary rows labelled Waiting for answer", () => {
  render(<ProjectThreads projectName="Alpha" onOpenThread={vi.fn()} threads={sessions.filter(t => t.project === "alpha").map(t => ({ id: t.id, title: t.title, status: t.status, project: t.project, updated: t.updated })) as never} />);
  expect(screen.getByRole("button", { name: "Waits for a permission" })).toBeTruthy();
  expect(screen.getByText("Waiting for answer")).toBeTruthy();
  expectNoNeedsYou();
});

it("Office (v6) and Office7: no waiting count in the sign, summary or legend; waiting threads still have their characters", () => {
  const { unmount } = render(<Office variant="mini" sessions={sessions} projects={[alpha, beta]} now={NOW} onOpenThread={vi.fn()} />);
  expectNoNeedsYou();
  for (const t of WAITING_TITLES) expect(screen.getByRole("button", { name: new RegExp(`${t} · Waiting for answer`) })).toBeTruthy();
  expect(document.body.textContent).toContain("WAITING FOR AN ANSWER");
  expect(document.body.textContent).not.toMatch(/WAITING FOR (YOU|AN ANSWER) ·/);
  unmount();
  render(<Office7 variant="mini" sessions={sessions} projects={[alpha, beta]} now={NOW} onOpenThread={vi.fn()} />);
  expectNoNeedsYou();
});
