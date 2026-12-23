import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Project } from "../types";
import type { Proposal, Todo } from "./api";

const api = vi.hoisted(() => ({ todoSave: vi.fn(), proposalRespond: vi.fn() }));
vi.mock("./api", () => ({ commanderApi: api }));
import { groupReviewTodos } from "./reviewGroups";
import { ProposalCard, useWaitingContext } from "./WaitingCard";
import type { WaitingThread } from "./describeWaiting";
import type { CommanderData } from "./useCommander";
import { useState } from "react";

const project = (id: string, name: string): Project => ({ id, name, path: `/p/${id}`, color: "#888", policy: "inherit", account: null, last: null });
const projects = [project("alpha", "Alpha")];
const todo = (id: string, over: Partial<Todo> = {}): Todo => ({
  id, title: `Todo ${id}`, description: "Fix the redirect loop. Add a test.", project: "alpha", owner: "thread", thread: "s1", status: "needs_review", due: null, check_back_at: null,
  verification: [{ requirement: "Tests pass", status: "met", evidence: null }], completion_basis: null, completion_note: null,
  created_at: "2026-11-07T10:00:00Z", updated_at: "2026-11-07T10:00:00Z", history: [], ...over,
});
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: "p1", tool: "freddai_start_task", summary: "start a task in Alpha: Build pricing", project: "alpha", arguments: { prompt: "Build pricing" }, status: "pending",
  result: null, error: null, thread: null, created_at: "2026-11-07T10:00:00Z", decided_at: null, caller_thread: "caller", ...over,
});
const threads = [{ id: "s1", title: "Fix login", status: "done", summary: { first_user_text: "Fix login", last_assistant_text: "Fixed it." } }];
const data = (over: Partial<CommanderData> = {}): CommanderData => ({ state: null, proposals: [proposal()], todos: [todo("t1")], activity: [], activityError: "", exists: true, error: "", loaded: true, refresh: vi.fn(async () => {}), ensure: vi.fn(async () => null), ...over });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

/** Test harness only: the pending proposal cards (as the inline question renders them, one per proposal) followed by the "To review" to-dos. There is no queue component any more. */
function WaitingTab({ data, projects, allThreads = [], commanderName = "Master Chief", onOpenThread, onReplyToThread, scopeProject }: {
  data: CommanderData; projects: Project[]; allThreads?: readonly WaitingThread[]; commanderName?: string; onOpenThread: (id: string) => void;
  onReplyToThread?: (threadId: string, text: string) => Promise<void>; scopeProject?: string;
}) {
  const [decided, setDecided] = useState<Record<string, Proposal>>({});
  const ctx = useWaitingContext(allThreads, projects, data.todos, commanderName, data.proposals);
  return <div>
    {data.proposals.filter(p => p.status === "pending").map(p => <ProposalCard key={p.id} proposal={p} decided={decided[p.id]} ctx={ctx} onOpenThread={onOpenThread} scopeProject={scopeProject}
      onDecided={r => { setDecided(d => ({ ...d, [r.id]: r })); void data.refresh(); }} />)}
  </div>;
}

const tab = (d = data(), onOpenThread = vi.fn()) => render(<WaitingTab data={d} projects={projects} allThreads={threads} commanderName="Chief" onOpenThread={onOpenThread} />);



const decisionThreads = [{ id: "s2", title: "Scout merge", status: "done", summary: { first_user_text: "x", last_assistant_text: "…", last_message_at: null, last_assistant_digest: { status: "DECISION NEEDED", decide: "- Commit baselines\n- Skip them" } } }];
const waitingThreads = [{ id: "s2", title: "Scout merge", status: "waiting", summary: { first_user_text: "x", last_assistant_text: "…", last_message_at: null, last_assistant_digest: { status: "DECISION NEEDED", decide: "- Commit baselines\n- Skip them" } } }];
const decisionTab = (onReplyToThread?: (id: string, t: string) => Promise<void>, d?: CommanderData) =>
  render(<WaitingTab data={d ?? data({ proposals: [], todos: [todo("t2", { title: "Decide: commit baselines?", description: "Thread paused at DECISION NEEDED.", thread: "s2" })] })} projects={projects} allThreads={decisionThreads} commanderName="Chief" onOpenThread={vi.fn()} onReplyToThread={onReplyToThread} />);





it("without onReplyToThread a decision to-do has no answer controls", () => {
  decisionTab(undefined);
  expect(screen.queryByPlaceholderText("Answer the thread…")).toBeNull();
  expect(screen.queryByRole("button", { name: "Commit baselines" })).toBeNull();
});

it("Yes, start it approves the proposal and refreshes; the outcome stays visible", async () => {
  const d = data({ todos: [] });
  api.proposalRespond.mockResolvedValue(proposal({ status: "approved", result: "Started", thread: "t9" }));
  const onOpenThread = vi.fn();
  tab(d, onOpenThread);
  fireEvent.click(screen.getByRole("button", { name: /Yes, start it/ }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledWith("p1", true, undefined));
  await waitFor(() => expect(d.refresh).toHaveBeenCalled());
});

it("No, don't declines", async () => {
  api.proposalRespond.mockResolvedValue(proposal({ status: "declined" }));
  tab(data({ todos: [] }));
  fireEvent.click(screen.getByRole("button", { name: /No, don't/ }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledWith("p1", false, undefined));
});

it("an edited prompt is sent with Yes", async () => {
  api.proposalRespond.mockResolvedValue(proposal({ status: "approved" }));
  tab(data({ todos: [] }));
  fireEvent.click(screen.getByText("Details"));
  fireEvent.click(screen.getByRole("button", { name: /Edit instructions/ }));
  fireEvent.change(screen.getByLabelText("Task prompt"), { target: { value: "Build pricing v2" } });
  fireEvent.click(screen.getByRole("button", { name: /Yes, start it/ }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledWith("p1", true, "Build pricing v2"));
});




it("shows the start level on a pending start-task card: Full access for bypass, Ask for approval for ask, nothing when absent", () => {
  tab(data({ todos: [], proposals: [proposal({ permission_mode: "bypass" })] }));
  expect(screen.getByText("Starts with")).toBeTruthy();
  expect(screen.getByText("Full access").getAttribute("data-level")).toBe("bypass");
  cleanup();
  tab(data({ todos: [], proposals: [proposal({ permission_mode: "ask" })] }));
  expect(screen.getByText("Ask for approval").getAttribute("data-level")).toBe("ask");
  cleanup();
  tab(data({ todos: [], proposals: [proposal()] }));
  expect(screen.queryByText("Starts with")).toBeNull();
});

it("Start with Ask instead approves with permission_mode ask, keeping an edited prompt", async () => {
  api.proposalRespond.mockResolvedValue(proposal({ status: "approved" }));
  tab(data({ todos: [], proposals: [proposal({ permission_mode: "bypass" })] }));
  fireEvent.click(screen.getByRole("button", { name: "Start with Ask instead" }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledWith("p1", true, undefined, undefined, { permissionMode: "ask" }));
  cleanup(); vi.clearAllMocks();
  api.proposalRespond.mockResolvedValue(proposal({ status: "approved" }));
  tab(data({ todos: [], proposals: [proposal({ permission_mode: "bypass" })] }));
  fireEvent.click(screen.getByText("Details"));
  fireEvent.click(screen.getByRole("button", { name: /Edit instructions/ }));
  fireEvent.change(screen.getByLabelText("Task prompt"), { target: { value: "Build pricing v2" } });
  fireEvent.click(screen.getByRole("button", { name: "Start with Ask instead" }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledWith("p1", true, "Build pricing v2", undefined, { permissionMode: "ask" }));
});

it("plain Yes on a Full access card sends no permission_mode argument", async () => {
  api.proposalRespond.mockResolvedValue(proposal({ status: "approved" }));
  tab(data({ todos: [], proposals: [proposal({ permission_mode: "bypass" })] }));
  fireEvent.click(screen.getByRole("button", { name: /Yes, start it/ }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledWith("p1", true, undefined));
  expect(api.proposalRespond.mock.calls[0]).toHaveLength(3);
});

it("Start with Ask instead is absent for ask, null and missing levels", () => {
  for (const permission_mode of ["ask", null, undefined] as const) {
    tab(data({ todos: [], proposals: [proposal({ permission_mode })] }));
    expect(screen.queryByRole("button", { name: "Start with Ask instead" })).toBeNull();
    cleanup();
  }
});

it("a failed Start with Ask instead shows the error loudly", async () => {
  api.proposalRespond.mockRejectedValue(new Error("host said no"));
  tab(data({ todos: [], proposals: [proposal({ permission_mode: "bypass" })] }));
  fireEvent.click(screen.getByRole("button", { name: "Start with Ask instead" }));
  expect((await screen.findByRole("alert")).textContent).toContain("host said no");
});

it("with nothing to review the To review section is absent (no empty-queue text, no count)", () => {
  tab(data({ proposals: [], todos: [] }));
  expect(screen.queryByRole("heading", { name: "To review" })).toBeNull();
  expect(screen.queryByText(/waiting on you|need a decision|needs you/i)).toBeNull();
});





it("a proposal with a linked thread shows the clickable thread line", () => {
  const onOpenThread = vi.fn();
  tab(data({ todos: [], proposals: [proposal({ tool: "freddai_send_message", summary: "send", arguments: { thread: "s1", message: "Hi" } })] }), onOpenThread);
  fireEvent.click(screen.getByRole("button", { name: "Fix login" }));
  expect(onOpenThread).toHaveBeenCalledWith("s1");
  expect(screen.queryByText("Idle, finished")).toBeNull();
});

it("a send-message proposal shows the message under its own label and the thread brief, never Last said", () => {
  tab(data({ todos: [], proposals: [proposal({ tool: "freddai_send_message", summary: "send", arguments: { thread: "s1", message: "Please rebase first." } })] }));
  const p = screen.getByRole("article", { name: /Proposal:/ });
  expect(within(p).getByText("Message to send")).toBeTruthy();
  expect(within(p).getByText("Please rebase first.")).toBeTruthy();
  expect(within(p).getByText("Result")).toBeTruthy();
  expect(p.textContent).not.toContain("Last said");
  expect(p.textContent).not.toContain("Done so far");
});

const RICH_ASK = "## Evidence\n\n- `freddai_mail_sources` shows the mailboxes\n- second line";
const RESULT_TEXT = "**Done:** mailbox checked.\n\n- item with `code`\n\n***No training***";
const richThreads = (status: string, text: string) => [{ id: "s1", title: "Fix login", status, summary: { first_user_text: "x", last_assistant_text: text } }];
const richTab = (status: string, text: string, ask = RICH_ASK) =>
  render(<WaitingTab data={data({ proposals: [], todos: [todo("t1", { title: ask.split("\n")[0]!, description: ask })] })} projects={projects} allThreads={richThreads(status, text)} commanderName="Chief" onOpenThread={vi.fn()} />);






// Regression: the store held two needs_review to-dos for one thread (auto-created `thread`-owned + one the Commander added), so "Needs you" showed the same card twice.
const dupPair = [
  todo("auto", { title: "Fix the login redirect loop and add a regression test for it", owner: "thread", thread: "s1", updated_at: "2026-11-07T10:00:05Z" }),
  todo("curated", { title: "Review the login fix", owner: "commander", thread: "s1", updated_at: "2026-11-07T10:00:09Z" }),
];
const unrelated = todo("other", { title: "Pick a hero image", thread: null, owner: "me" });

it("groupReviewTodos merges to-dos for one thread under the curated primary", () => {
  const g = groupReviewTodos([...dupPair, unrelated]);
  expect(g.map(x => x.key)).toEqual(["thread:s1", "todo:other"]);
  expect(g[0].primary.id).toBe("curated");
  expect(g[0].merged.map(t => t.id)).toEqual(["auto"]);
});
it("groupReviewTodos falls back to the most recent when every member is thread-owned, and keeps distinct threads and thread-less to-dos apart", () => {
  const g = groupReviewTodos([todo("a", { thread: "s1", updated_at: "2026-11-07T10:00:01Z" }), todo("b", { thread: "s1", updated_at: "2026-11-07T10:00:02Z" }), todo("c", { thread: "s2" }), todo("d", { thread: null }), todo("e", { thread: null }), todo("f", { thread: "s1", status: "done" })]);
  expect(g.map(x => x.key)).toEqual(["thread:s1", "thread:s2", "todo:d", "todo:e"]);
  expect(g[0].primary.id).toBe("b");
});
it("groupReviewTodos leaves out a group a pending proposal already represents", () => {
  expect(groupReviewTodos(dupPair, [proposal({ todo_id: "auto" })])).toEqual([]);
  expect(groupReviewTodos(dupPair, [proposal({ todo_id: "auto", status: "approved" })])).toHaveLength(1);
});


