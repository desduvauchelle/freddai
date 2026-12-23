import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommanderState, Proposal, Todo } from "./api";
import type { Message, Project } from "../types";

const api = vi.hoisted(() => ({
  state: vi.fn(), todos: vi.fn(), todoSave: vi.fn(), notes: vi.fn(), proposals: vi.fn(), proposalRespond: vi.fn(), memory: vi.fn(), activity: vi.fn(),
}));
vi.mock("./api", () => ({ commanderApi: api }));
vi.mock("../Dormouse", () => ({ Dormouse: () => <div /> }));
vi.mock("../VoiceControls", () => ({ MicButton: () => null }));
vi.mock("../voice", () => ({ useVoice: () => ({ status: { ready: true }, phase: "idle" }) }));

import { CommanderView } from "./CommanderView";
import { CommanderTools } from "./CommanderTools";
import { CommanderTrailingContext } from "./TrailingContext";
import { ThreadTranscript } from "../../conversation/ThreadTranscript";
import { LAST_VISIT_KEY } from "./away";

const projects: Project[] = [{ id: "cmd", name: "Commander", path: "/c", color: "#888", policy: "inherit", account: null, last: null, kind: "commander" } as Project];
const state = (over: Partial<CommanderState> = {}): CommanderState => ({ project: { id: "cmd", name: "Commander", path: "/c", objective: null, account: null, model: null }, thread_id: "chief-main", status: { needs_you: 44, running: 0, done_today: 0 }, ...over });
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const proposal = (id: string, over: Partial<Proposal> = {}): Proposal => ({
  id, tool: "freddai_start_task", summary: `Start ${id}`, project: null, arguments: { prompt: "Review" }, status: "pending",
  result: null, error: null, thread: null, created_at: ago(HOUR), decided_at: null, caller_thread: "chief-main", ...over,
});
/** 44 pending: one fresh for this chief conversation, one fresh for another conversation, 42 older than a day. */
const fortyFour = (): Proposal[] => [
  proposal("mine"), proposal("elsewhere", { caller_thread: "some-other-thread" }),
  ...Array.from({ length: 42 }, (_, i) => proposal(`old-${i}`, { created_at: ago(30 * HOUR + i * HOUR), caller_thread: i % 2 ? "chief-main" : undefined })),
];
const msg = (id: string, role: string, text: string, time: number) => ({ id, role, text, at: time, attachments: [] }) as unknown as Message;
const MESSAGES = [msg("m1", "user", "do the thing", 1000), msg("m2", "assistant", "last reply", 3000)];
const view = () => render(<CommanderView projects={projects} renderConversation={() =>
  <ThreadTranscript messages={MESSAGES}><CommanderTrailingContext.Consumer>{t => t}</CommanderTrailingContext.Consumer></ThreadTranscript>}
  onSelectThread={vi.fn()} onOpenThread={vi.fn()} onNewThread={vi.fn(async () => {})} />);
const todo = (id: string, over: Partial<Todo> = {}): Todo => ({
  id, title: `Todo ${id}`, description: "Fix it.", project: "cmd", owner: "thread", thread: "s1", status: "needs_review", due: null, check_back_at: null,
  verification: [], completion_basis: null, completion_note: null, created_at: "2026-11-07T10:00:00Z", updated_at: "2026-11-07T10:00:00Z", history: [], ...over,
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(LAST_VISIT_KEY, String(Date.now() - 3 * HOUR)); // away for hours: the welcome strip is shown, but never with a waiting card
  api.state.mockResolvedValue(state()); api.todos.mockResolvedValue([]); api.notes.mockResolvedValue([]); api.memory.mockResolvedValue([]); api.activity.mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("44 pending proposals: no queue anywhere, exactly one Yes/No question at the end of the transcript", async () => {
  api.proposals.mockResolvedValue(fortyFour());
  api.todos.mockResolvedValue([todo("r1")]);
  view();
  const group = await screen.findByRole("group", { name: "Needs your answer" });
  expect(group.className).toBe("proposal-questions");
  expect(within(group).getAllByRole("article")).toHaveLength(1);
  expect(within(group).getByRole("article", { name: "Proposal: Start mine" })).toBeTruthy();
  expect(within(group).getByRole("button", { name: /^Yes/ })).toBeTruthy();
  expect(within(group).getByRole("button", { name: /^No/ })).toBeTruthy();
  expect(screen.getAllByRole("article", { name: /^Proposal:/ })).toHaveLength(1);
  // It is the last thing in the transcript, after the latest message.
  expect(screen.getByText("last reply").compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole("article", { name: "Proposal: Start elsewhere" })).toBeNull();
  // No tray, tab, count, badge or away card.
  expect(document.querySelector(".commander-approvals")).toBeNull();
  expect(screen.queryByLabelText("Waiting on you")).toBeNull();
  expect(document.querySelector(".commander-tools-badge")).toBeNull();
  expect(screen.queryByTitle(/waiting on you/i)).toBeNull();
  expect(screen.queryByText(/\bwaiting on you\b|needs you/i)).toBeNull();
  const away = screen.queryByRole("complementary", { name: "While you were away" });
  if (away) expect(within(away).queryByText(/waiting/i)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Tools" }));
  const tabs = within(await screen.findByRole("dialog", { name: "Commander tools" })).getAllByRole("tab");
  expect(tabs.map(t => t.textContent)).not.toContain("Needs you");
  expect(tabs.every(t => !t.querySelector("b"))).toBe(true);
});

it("Yes approves once; the question leaves the transcript", async () => {
  api.proposals.mockResolvedValue([proposal("mine")]);
  api.proposalRespond.mockResolvedValue(proposal("mine", { status: "approved", decided_at: new Date().toISOString() }));
  view();
  fireEvent.click(await screen.findByRole("button", { name: /^Yes/ }));
  await waitFor(() => expect(screen.queryByRole("group", { name: "Needs your answer" })).toBeNull());
  expect(api.proposalRespond).toHaveBeenCalledTimes(1);
  expect(api.proposalRespond).toHaveBeenCalledWith("mine", true, undefined);
});

it("No declines once", async () => {
  api.proposals.mockResolvedValue([proposal("mine")]);
  api.proposalRespond.mockResolvedValue(proposal("mine", { status: "declined", decided_at: new Date().toISOString() }));
  view();
  fireEvent.click(await screen.findByRole("button", { name: /^No/ }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledWith("mine", false, undefined));
  expect(api.proposalRespond).toHaveBeenCalledTimes(1);
});

it("a failed answer is shown on the question and the question stays", async () => {
  api.proposals.mockResolvedValue([proposal("mine")]);
  api.proposalRespond.mockRejectedValue(new Error("host offline"));
  view();
  fireEvent.click(await screen.findByRole("button", { name: /^Yes/ }));
  expect((await screen.findByRole("alert")).textContent).toContain("host offline");
  expect(screen.getByRole("group", { name: "Needs your answer" })).toBeTruthy();
});

it("a proposal without a caller_thread is asked in the chief's main conversation; one from another conversation is not", async () => {
  api.proposals.mockResolvedValue([proposal("email-follow-up", { caller_thread: undefined }), proposal("elsewhere", { caller_thread: "other" })]);
  view();
  expect(await screen.findByRole("article", { name: "Proposal: Start email-follow-up" })).toBeTruthy();
  expect(screen.queryByRole("article", { name: "Proposal: Start elsewhere" })).toBeNull();
});

it("in the empty chief chat only a proposal with no originating conversation is asked, inline, with nothing else approval-related", async () => {
  api.state.mockResolvedValue(state({ thread_id: null }));
  api.proposals.mockResolvedValue([proposal("email-follow-up", { caller_thread: undefined }), proposal("elsewhere", { caller_thread: "other" })]);
  render(<CommanderView projects={projects} renderConversation={() => null} onSelectThread={vi.fn()} onOpenThread={vi.fn()} onNewThread={vi.fn(async () => {})} />);
  const group = await screen.findByRole("group", { name: "Needs your answer" });
  expect(within(group).getAllByRole("article")).toHaveLength(1);
  expect(screen.queryByLabelText("Waiting on you")).toBeNull();
});

it("a proposal pending for more than 24 hours is shown nowhere", async () => {
  api.proposals.mockResolvedValue([proposal("stale", { created_at: ago(25 * HOUR) }), proposal("stale-main", { created_at: ago(48 * HOUR), caller_thread: undefined })]);
  view();
  await screen.findByText("last reply");
  await waitFor(() => expect(api.proposals).toHaveBeenCalled());
  await new Promise(r => setTimeout(r, 50));
  expect(screen.queryByRole("group", { name: "Needs your answer" })).toBeNull();
  expect(screen.queryByRole("article", { name: /^Proposal:/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Tools" }));
  await screen.findByRole("dialog", { name: "Commander tools" });
  expect(screen.queryByRole("article", { name: /^Proposal:/ })).toBeNull();
});

it("a needs_review to-do is a headingless row at the very end of the Board: Not reviewed chip, actions, not in Next or any count", async () => {
  const data = { state: state(), proposals: fortyFour(), todos: [todo("r1", { project: "alpha" }), todo("o1", { project: "alpha", status: "open", title: "Open one" })], activity: [], activityError: "", exists: true, error: "", loaded: true, refresh: vi.fn(async () => {}), ensure: vi.fn(async () => null) };
  api.todoSave.mockResolvedValue(todo("r1", { status: "done" }));
  const onOpenThread = vi.fn();
  const alpha = { id: "alpha", name: "Alpha", path: "/a", color: "#888", policy: "inherit", account: null, last: null } as Project;
  const { container } = render(<CommanderTools data={data} projects={[...projects, alpha]} commanderId="cmd" initialTab="board" onOpenThread={onOpenThread} onClose={vi.fn()} allThreads={[]} />);
  expect(screen.queryByRole("region", { name: "To review" })).toBeNull();
  expect(screen.queryByRole("heading", { name: /review/i })).toBeNull();
  const next = screen.getByRole("region", { name: "Next" });
  expect(within(next).getByRole("heading").textContent).toBe("Next1");
  expect(within(next).queryByText("Todo r1")).toBeNull();
  const rows = container.querySelector(".chief-review-rows") as HTMLElement;
  expect(next.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(rows).getByText("Not reviewed")).toBeTruthy();
  expect(container.textContent).not.toMatch(/needs? you|waiting on you/i);
  fireEvent.click(within(rows).getByRole("button", { name: "Open thread: Todo r1" }));
  expect(onOpenThread).toHaveBeenCalledWith("s1");
  fireEvent.click(within(rows).getByRole("button", { name: "Mark done" }));
  await waitFor(() => expect(api.todoSave).toHaveBeenCalledWith({ id: "r1", status: "done", completion_basis: "user_confirmed" }));
  expect(within(rows).getByRole("button", { name: "Dismiss" })).toBeTruthy();
  expect(screen.queryByRole("article", { name: /^Proposal:/ })).toBeNull();
});
