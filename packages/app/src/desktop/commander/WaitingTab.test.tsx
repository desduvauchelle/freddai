import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Project } from "../types";
import type { Proposal, Todo } from "./api";

const api = vi.hoisted(() => ({ todoSave: vi.fn(), proposalRespond: vi.fn() }));
vi.mock("./api", () => ({ commanderApi: api }));
import { WaitingTab, groupReviewTodos } from "./CommanderTools";
import type { CommanderData } from "./useCommander";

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

const tab = (d = data(), onOpenThread = vi.fn()) => render(<WaitingTab data={d} projects={projects} allThreads={threads} commanderName="Chief" onOpenThread={onOpenThread} />);

it("explains a proposal and a to-do in labelled rows", () => {
  tab();
  expect(screen.getByText("2 things need a decision from you.")).toBeTruthy();
  const p = screen.getByRole("article", { name: "Proposal: start a task in Alpha: Build pricing" });
  expect(within(p).getByText("Approval pending")).toBeTruthy();
  expect(within(p).getByText("Task to start")).toBeTruthy();
  expect(within(p).getByText("Build pricing")).toBeTruthy();
  for (const l of ["Request", "Done so far", "The question"]) expect(within(p).queryByText(l)).toBeNull();
  for (const l of ["If you say yes", "If you say no"]) expect(within(p).queryByText(l)).toBeNull();
  expect(within(p).getByRole("button", { name: "Yes, start it" })).toBeTruthy();
  expect(within(p).getByRole("button", { name: "No, don't" })).toBeTruthy();
  expect(within(p).getByText("Start this task in Alpha?")).toBeTruthy();
  const t = screen.getByRole("article", { name: "To-do to review: Todo t1" });
  expect(within(t).getByText("Result to review")).toBeTruthy();
  expect(within(t).getByText("Todo t1")).toBeTruthy();
  expect(within(t).getByText("Fixed it.")).toBeTruthy();
  expect(within(t).getByText("1 of 1 checks met")).toBeTruthy();
  expect(within(t).queryByText("Idle, finished")).toBeNull();
  expect(t.textContent).not.toContain("Idle, finished");
  expect(t.textContent).not.toContain("Thread status");
  expect(within(t).getByText("Result")).toBeTruthy();
  for (const gone of ["If you say yes", "If you drop it", "Is this done the way you wanted?", "Done so far"]) expect(within(t).queryByText(gone)).toBeNull();
  expect(within(t).queryByPlaceholderText("Answer the thread…")).toBeNull();
});

it("the linked thread title is a control that opens the thread", () => {
  const onOpenThread = vi.fn();
  tab(data({ proposals: [] }), onOpenThread);
  fireEvent.click(screen.getByRole("button", { name: "Fix login" }));
  expect(onOpenThread).toHaveBeenCalledWith("s1");
});

const decisionThreads = [{ id: "s2", title: "Scout merge", status: "done", summary: { first_user_text: "x", last_assistant_text: "…", last_message_at: null, last_assistant_digest: { status: "DECISION NEEDED", decide: "- Commit baselines\n- Skip them" } } }];
const waitingThreads = [{ id: "s2", title: "Scout merge", status: "waiting", summary: { first_user_text: "x", last_assistant_text: "…", last_message_at: null, last_assistant_digest: { status: "DECISION NEEDED", decide: "- Commit baselines\n- Skip them" } } }];
const decisionTab = (onReplyToThread?: (id: string, t: string) => Promise<void>, d?: CommanderData) =>
  render(<WaitingTab data={d ?? data({ proposals: [], todos: [todo("t2", { title: "Decide: commit baselines?", description: "Thread paused at DECISION NEEDED.", thread: "s2" })] })} projects={projects} allThreads={decisionThreads} commanderName="Chief" onOpenThread={vi.fn()} onReplyToThread={onReplyToThread} />);

it("a decision to-do shows options and a reply box; clicking an option sends it, then saves in_progress", async () => {
  const reply = vi.fn().mockResolvedValue(undefined);
  api.todoSave.mockResolvedValue(todo("t2"));
  const d = data({ proposals: [], todos: [todo("t2", { title: "Decide: commit baselines?", description: null, thread: "s2" })] });
  decisionTab(reply, d);
  expect(screen.getByText("Decision needed")).toBeTruthy();
  expect(screen.queryByText("Thread status: DECISION NEEDED")).toBeNull();
  expect(screen.getByPlaceholderText("Answer the thread…")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Skip them" }));
  await waitFor(() => expect(reply).toHaveBeenCalledWith("s2", "Decision on “Commit baselines?”: Skip them"));
  await waitFor(() => expect(api.todoSave).toHaveBeenCalledWith({ id: "t2", status: "in_progress" }));
  await waitFor(() => expect(d.refresh).toHaveBeenCalled());
});

it("Enter in the reply box sends the typed answer; Shift+Enter does not", async () => {
  const reply = vi.fn().mockResolvedValue(undefined);
  api.todoSave.mockResolvedValue(todo("t2"));
  decisionTab(reply);
  const box = screen.getByPlaceholderText("Answer the thread…");
  fireEvent.change(box, { target: { value: "Yes, commit them" } });
  fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
  expect(reply).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(reply).toHaveBeenCalledWith("s2", "Decision on “Commit baselines?”: Yes, commit them"));
});

it("a failed send shows the error, keeps the text and does not touch the to-do", async () => {
  const reply = vi.fn().mockRejectedValue(new Error("thread is archived"));
  decisionTab(reply);
  const box = screen.getByPlaceholderText("Answer the thread…") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "Go ahead" } });
  fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
  expect((await screen.findByRole("alert")).textContent).toContain("thread is archived");
  expect(api.todoSave).not.toHaveBeenCalled();
  expect(box.value).toBe("Go ahead");
});

it("a send that worked but a failed save says exactly that", async () => {
  const reply = vi.fn().mockResolvedValue(undefined);
  api.todoSave.mockRejectedValue(new Error("host offline"));
  decisionTab(reply);
  fireEvent.click(screen.getByRole("button", { name: "Commit baselines" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("answer was sent to the thread");
  expect(alert.textContent).toContain("host offline");
});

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

it("Yes marks the to-do done; Drop drops it; there is no needs-more-work action", async () => {
  api.todoSave.mockResolvedValue(todo("t1"));
  const d = data({ proposals: [] });
  tab(d);
  expect(screen.queryByRole("button", { name: "No, needs more work" })).toBeNull();
  expect(["Yes, it's done", "Drop it", "Open thread"].map((n) => screen.getAllByRole("button", { name: n }).length > 0)).toEqual([true, true, true]);
  fireEvent.click(screen.getByRole("button", { name: "Yes, it's done" }));
  await waitFor(() => expect(api.todoSave).toHaveBeenCalledWith({ id: "t1", status: "done", completion_basis: "user_confirmed" }));
  fireEvent.click(screen.getByRole("button", { name: "Drop it" }));
  await waitFor(() => expect(api.todoSave).toHaveBeenCalledWith({ id: "t1", status: "dropped" }));
  expect(d.refresh).toHaveBeenCalled();
});

it("Open thread passes the right id for a to-do and Open conversation for a proposal", () => {
  const onOpenThread = vi.fn();
  tab(data(), onOpenThread);
  fireEvent.click(screen.getByRole("button", { name: /Open thread/ }));
  expect(onOpenThread).toHaveBeenLastCalledWith("s1");
  fireEvent.click(screen.getByRole("button", { name: /Open conversation/ }));
  expect(onOpenThread).toHaveBeenLastCalledWith("caller");
});

it("a rejected save shows an alert on the card", async () => {
  api.todoSave.mockRejectedValue(new Error("host offline"));
  tab(data({ proposals: [] }));
  fireEvent.click(screen.getByRole("button", { name: "Yes, it's done" }));
  expect((await screen.findByRole("alert")).textContent).toContain("host offline");
  api.proposalRespond.mockRejectedValue(new Error("no route"));
  cleanup();
  tab(data({ todos: [] }));
  fireEvent.click(screen.getByRole("button", { name: /Yes, start it/ }));
  expect((await screen.findByRole("alert")).textContent).toContain("no route");
});

it("shows an empty state", () => {
  tab(data({ proposals: [], todos: [] }));
  expect(screen.getByText("Nothing is waiting on you.")).toBeTruthy();
});

it("a manager's to-do and proposal are answered in the manager's own store (project passed through)", async () => {
  api.todoSave.mockResolvedValue(todo("t1"));
  api.proposalRespond.mockResolvedValue(proposal({ status: "approved" }));
  render(<WaitingTab data={data()} projects={projects} allThreads={threads} commanderName="Alpha" scopeProject="alpha" onOpenThread={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Yes, it's done" }));
  await waitFor(() => expect(api.todoSave).toHaveBeenCalledWith({ id: "t1", status: "done", completion_basis: "user_confirmed" }, "alpha"));
  fireEvent.click(screen.getByRole("button", { name: /Yes, start it/ }));
  await waitFor(() => expect(api.proposalRespond).toHaveBeenCalledWith("p1", true, undefined, "alpha"));
});

it("a to-do the host cannot find keeps the error visible and reloads the list", async () => {
  api.todoSave.mockRejectedValue(new Error("To-do not found"));
  const d = data({ proposals: [] });
  tab(d);
  fireEvent.click(screen.getByRole("button", { name: "Yes, it's done" }));
  expect((await screen.findByRole("alert")).textContent).toContain("To-do not found");
  expect(d.refresh).toHaveBeenCalled();
});

it("a waiting thread gets an Answer in thread button instead of a reply box", () => {
  const onOpenThread = vi.fn(), reply = vi.fn();
  render(<WaitingTab data={data({ proposals: [], todos: [todo("t2", { title: "Decide: commit baselines?", thread: "s2" })] })} projects={projects} allThreads={waitingThreads} commanderName="Chief" onOpenThread={onOpenThread} onReplyToThread={reply} />);
  expect(screen.getByText("This thread is waiting on a question or permission inside the thread.")).toBeTruthy();
  expect(screen.queryByPlaceholderText("Answer the thread…")).toBeNull();
  expect(screen.queryByRole("button", { name: "Skip them" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Answer in thread" }));
  expect(onOpenThread).toHaveBeenCalledWith("s2");
  expect(reply).not.toHaveBeenCalled();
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

it("the ask shows only its first plain line (no markdown, no Show more) with the whole ask in a tooltip", () => {
  richTab("done", RESULT_TEXT);
  const t = screen.getByRole("article", { name: /To-do to review/ });
  const ask = t.querySelector(".commander-wask") as HTMLElement;
  expect(within(ask).getByText("You asked")).toBeTruthy();
  expect(ask.querySelector("p")!.textContent).toBe("Evidence");
  expect(ask.getAttribute("title")).toContain("freddai_mail_sources");
  expect(t.textContent).not.toContain("## ");
  expect(t.textContent).not.toContain("LATEST FROM THE THREAD");
  expect(within(t).queryByText("Show more")).toBeNull();
});

it("the result is rendered as markdown: **Done:** is a <strong>, no literal asterisks", () => {
  richTab("done", RESULT_TEXT);
  const t = screen.getByRole("article", { name: /To-do to review/ });
  const body = t.querySelector(".commander-wresult")!;
  expect(body.querySelector("strong")?.textContent).toBe("Done:");
  expect(body.textContent).not.toContain("*");
  expect(body.querySelector("code")?.textContent).toBe("code");
  expect(body.querySelector("li")).toBeTruthy();
});

it("a thread card result shows only the PROOF with STATUS as a badge; header carries the age, no 'Idle, finished' or 'Thread status'", () => {
  richTab("done", "Intro text\n\n---\n**STATUS: DONE**\n\n**ASK**\n- the ask\n\n**PROOF**\n- Sent the mail, **verified**\n\n**NEXT**\n- more work");
  const t = screen.getByRole("article", { name: /To-do to review/ });
  expect(within(t).getByText("DONE")).toBeTruthy();
  const res = t.querySelector(".commander-wresult")!;
  expect(res.textContent).toContain("Sent the mail, verified");
  expect(res.textContent).not.toContain("more work");
  expect(res.textContent).not.toContain("Intro text");
  expect(t.querySelector(".commander-wthread .commander-wage")).toBeTruthy();
  expect(t.textContent).not.toContain("Idle, finished");
  expect(t.textContent).not.toContain("Thread status");
});

it("a thread that is not finished keeps a compact status indicator", () => {
  richTab("running", "Working on it.");
  const t = screen.getByRole("article", { name: /To-do to review/ });
  expect(t.querySelector(".commander-wstate")?.textContent).toBe("Still running");
  cleanup();
  richTab("failed", "Broke.");
  expect(screen.getByRole("article", { name: /To-do to review/ }).querySelector(".commander-wstate")?.textContent).toBe("Failed");
});

it("shows the user question bold above 'You asked' and badges the card as a decision", () => {
  tab(data({ proposals: [], todos: [todo("t1", { user_question: "Ship it today?" })] }));
  const card = screen.getByRole("article", { name: "To-do to review: Todo t1" });
  const q = within(card).getByText("Ship it today?");
  expect(q.tagName).toBe("STRONG");
  expect(within(card).getByText("Decision needed")).toBeTruthy();
  const asked = within(card).getByText("You asked");
  expect(q.compareDocumentPosition(asked) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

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

it("shows one card for two to-dos on the same thread, with the other title as an Also line", () => {
  tab(data({ proposals: [], todos: [...dupPair, unrelated] }));
  expect(screen.getAllByRole("article")).toHaveLength(2);
  expect(screen.getByText("2 things need a decision from you.")).toBeTruthy();
  const c = screen.getByRole("article", { name: "To-do to review: Review the login fix" });
  expect(within(c).getByText("Also: Fix the login redirect loop and add a regression test for it")).toBeTruthy();
  expect(screen.getByRole("article", { name: "To-do to review: Pick a hero image" }).textContent).not.toContain("Also:");
});

it("answering the merged card applies to every to-do in it", async () => {
  api.todoSave.mockResolvedValue({});
  tab(data({ proposals: [], todos: dupPair }));
  fireEvent.click(screen.getByRole("button", { name: "Drop it" }));
  await waitFor(() => expect(api.todoSave).toHaveBeenCalledTimes(2));
  expect(api.todoSave.mock.calls.map(c => c[0]).sort((a, b) => a.id.localeCompare(b.id))).toEqual([{ id: "auto", status: "dropped" }, { id: "curated", status: "dropped" }]);
});
