import { describe, expect, it } from "vitest";
import type { Proposal, Todo } from "./api";
import { classifyTodo, deriveOptions, describeWaiting, extractThreadCard, plainFirstLine, relativeAge, threadBrief, threadSays, threadState, todoQuestion, type WaitingContext, type WaitingThread } from "./describeWaiting";

const thread = (id: string, over: Partial<WaitingThread> = {}): WaitingThread => ({ id, title: `Thread ${id}`, status: "done", error: null, summary: { first_user_text: "Original ask", last_assistant_text: "All done here." }, ...over });
const todo = (id: string, over: Partial<Todo> = {}): Todo => ({
  id, title: `Todo ${id}`, description: null, project: "p1", owner: "thread", thread: null, status: "needs_review", due: null, check_back_at: null, verification: [],
  completion_basis: null, completion_note: null, created_at: "2026-11-07T10:00:00Z", updated_at: "2026-11-07T11:00:00Z", history: [], ...over,
});
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: "pr1", tool: "freddai_start_task", summary: "start a task in Alpha: Build pricing", project: "p1", arguments: { prompt: "Build pricing" }, status: "pending",
  result: null, error: null, thread: null, created_at: "2026-11-07T10:00:00Z", decided_at: null, ...over,
});
const ctx = (over: Partial<WaitingContext> = {}): WaitingContext => ({
  threadsById: { s1: thread("s1"), s2: thread("s2", { status: "running", title: "Release notes" }), s3: thread("s3", { status: "failed", error: "ECONNREFUSED" }) },
  projectsById: { p1: { name: "Alpha", color: "#123" } }, todosById: {}, commanderName: "Chief", ...over,
});
const P = (p: Proposal, c = ctx()) => describeWaiting({ type: "proposal", proposal: p }, c);
const T = (t: Todo, c = ctx()) => describeWaiting({ type: "todo", todo: t }, c);

describe("proposals", () => {
  it("start_task", () => {
    const d = P(proposal({ caller_thread: "s1" }));
    expect(d).toMatchObject({ kind: "proposal", tag: "Approval pending", projectName: "Alpha", request: "Chief wants to start a task in Alpha: Build pricing.", done: "Nothing yet. This would start new work.",
      question: "Start this task in Alpha?", no: "Nothing starts. The proposal is dismissed.", yesLabel: "Yes, start it", noLabel: "No, don't", threadId: "s1", threadLabel: "Open conversation", details: { prompt: "Build pricing" } });
    expect(d.yes).toBe("A new thread starts in Alpha with the instructions below, and Chief reports back when it finishes.");
  });
  it("start_task uses the linked to-do title, and falls back to the summary when it is gone", () => {
    expect(P(proposal({ todo_id: "t1" }), ctx({ todosById: { t1: todo("t1", { title: "Ship pricing" }) } })).request).toBe("To-do: Ship pricing.");
    expect(P(proposal({ todo_id: "gone" })).request).toBe("Chief wants to start a task in Alpha: Build pricing.");
  });
  it("start_task without a known project or caller", () => {
    const d = P(proposal({ project: "zzz" }));
    expect(d.projectName).toBeNull(); expect(d.question).toBe("Start this task in the project?"); expect(d.threadId).toBeNull();
  });
  it("send_message queue / interrupt, target thread status and last words", () => {
    const q = P(proposal({ tool: "freddai_send_message", summary: "send a message", arguments: { thread: "s1", mode: "queue", message: "Hi" } }));
    expect(q.question).toBe("Send this message to “Thread s1”? It will be queued after its current work.");
    expect(q.done).toBe("“Thread s1” finished. Last said: All done here.");
    expect(q).toMatchObject({ yes: "The message is sent to that thread.", no: "Nothing is sent.", yesLabel: "Yes, send it", threadId: "s1", threadLabel: "Open thread", details: { prompt: "Hi" } });
    const i = P(proposal({ tool: "freddai_send_message", arguments: { thread: "s2", mode: "interrupt" } }));
    expect(i.question).toBe("Send this message to “Release notes”? It will interrupt what it is doing.");
    expect(i.done).toContain("still running");
  });
  it("send_message with a missing thread or no target", () => {
    const gone = P(proposal({ tool: "freddai_send_message", arguments: { thread: "nope" } }));
    expect(gone.done).toBe("The thread is no longer available."); expect(gone.question).toContain("that thread"); expect(gone.threadId).toBe("nope");
    const none = P(proposal({ tool: "freddai_send_message", arguments: {}, caller_thread: "s1" }));
    expect(none.done).toBe("Nothing yet. No target thread was named."); expect(none.question).toBe("Send this message to that thread?"); expect(none.threadId).toBe("s1");
  });
  it("gmail_send with and without subject / array recipients", () => {
    const g = P(proposal({ tool: "freddai_gmail_send", summary: "send an email", arguments: { to: "a@b.c", subject: "Hello" } }));
    expect(g.question).toBe("Send this email to a@b.c? Subject: “Hello”."); expect(g.yesLabel).toBe("Yes, send it");
    expect(P(proposal({ tool: "freddai_gmail_send", arguments: { to: ["a@b.c", "d@e.f"] } })).question).toBe("Send this email to a@b.c, d@e.f?");
    expect(P(proposal({ tool: "freddai_gmail_send", arguments: {} })).question).toBe("Send this email to the recipient?");
    expect(P(proposal({ tool: "freddai_mail_send", arguments: { to: "a@b.c", subject: "Hello" } })).question).toBe("Send this email to a@b.c? Subject: “Hello”.");
    expect(describeWaiting({ type: "proposal", proposal: proposal({ tool: "freddai_mail_send", arguments: { to: "a@b.c", body: "Hi" } }) }, ctx()).payload?.label).toBe("Email to send");
  });
  it("schedule, trigger and calendar tools", () => {
    for (const tool of ["freddai_save_schedule", "freddai_schedule_action", "freddai_save_google_trigger", "freddai_google_trigger_action"])
      expect(P(proposal({ tool, summary: "pause the nightly run" })).question).toBe("Allow this schedule change? Pause the nightly run.");
    const c = P(proposal({ tool: "freddai_calendar_event_create", summary: "add lunch on Friday" }));
    expect(c.question).toBe("Make this calendar change? Add lunch on Friday."); expect(c.yesLabel).toBe("Yes, allow");
  });
  it("soul_propose shows the reason", () => {
    expect(P(proposal({ tool: "freddai_soul_propose", arguments: { reason: "You asked for shorter replies." } })).question).toBe("Let Chief change its own instructions? Reason: You asked for shorter replies.");
    expect(P(proposal({ tool: "freddai_soul_propose", arguments: {} })).question).toBe("Let Chief change its own instructions?");
  });
  it("unknown tools never leak ids or undefined", () => {
    const d = P(proposal({ tool: "freddai_mystery_thing", summary: "", arguments: {} }));
    expect(d.question).toBe("Allow Chief to do something (no description was given)?");
    expect(JSON.stringify(d)).not.toMatch(/undefined|null"|freddai_/);
    expect(P(proposal({ tool: "freddai_other", summary: "tidy the inbox." })).question).toBe("Allow Chief to tidy the inbox?");
  });
});

const digest = (d: NonNullable<NonNullable<WaitingThread["summary"]>["last_assistant_digest"]>, over: Partial<WaitingThread> = {}) =>
  thread("d", { summary: { first_user_text: "Original ask", last_assistant_text: "The start of the last message", last_message_at: null, last_assistant_digest: d }, ...over });

describe("classifyTodo", () => {
  const th = thread("s1");
  it("decision via a Decide: title, a question mark, or DECISION NEEDED text", () => {
    expect(classifyTodo(todo("1", { title: "Decide: commit baselines" }), th)).toBe("decision");
    expect(classifyTodo(todo("1", { title: "Which db do we use?" }), th)).toBe("decision");
    expect(classifyTodo(todo("1", { title: "Ship it now?" }), th)).toBe("decision");
    expect(classifyTodo(todo("1", { description: "Thread paused at DECISION NEEDED." }), th)).toBe("decision");
  });
  it("decision via the thread digest even when the title is neutral", () => {
    expect(classifyTodo(todo("1", { title: "Baselines" }), digest({ status: "DECISION NEEDED" }))).toBe("decision");
    expect(classifyTodo(todo("1", { title: "Baselines" }), digest({ status: "BLOCKED" }))).toBe("decision");
    expect(classifyTodo(todo("1", { title: "Baselines" }), digest({ decide: "- a\n- b" }))).toBe("decision");
  });
  it("decision via a thread that waits for an answer", () => {
    expect(classifyTodo(todo("1", { title: "Baselines" }), thread("w", { status: "waiting" }))).toBe("decision");
  });
  it("review by default, also without a thread", () => {
    expect(classifyTodo(todo("1", { title: "Fix the redirect" }), th)).toBe("review");
    expect(classifyTodo(todo("1"), undefined)).toBe("review");
    expect(classifyTodo(todo("1"), digest({ status: "DONE" }))).toBe("review");
  });
  it("approval via a pending proposal for the to-do or an Approve title", () => {
    expect(classifyTodo(todo("t1"), th, proposal({ todo_id: "t1" }))).toBe("approval");
    expect(classifyTodo(todo("t1"), th, proposal({ todo_id: "other" }))).toBe("review");
    expect(classifyTodo(todo("t1", { title: "Approve the invoice" }), th)).toBe("approval");
  });
});

describe("threadState", () => {
  const now = Date.now();
  it("labels each state", () => {
    expect(threadState(thread("a", { status: "running" }), now)).toMatchObject({ live: "running", label: "Still running", title: "Thread a" });
    expect(threadState(thread("a", { status: "starting" }), now).label).toBe("Still running");
    expect(threadState(thread("a", { status: "waiting" }), now)).toMatchObject({ live: "waiting", label: "Waiting for your answer" });
    expect(threadState(thread("a", { status: "done" }), now)).toMatchObject({ live: "idle", label: "Idle, finished" });
    expect(threadState(thread("a", { status: "stopped" }), now)).toMatchObject({ live: "idle", label: "Idle, stopped" });
    expect(threadState(thread("a", { status: "failed" }), now)).toMatchObject({ live: "failed", label: "Failed" });
    expect(threadState(undefined, now)).toMatchObject({ live: "missing", label: "No linked thread", lastActiveAt: null });
  });
  it("last active comes from the last message, else the session update", () => {
    expect(threadState(thread("a", { updated: 5, summary: { first_user_text: null, last_assistant_text: null, last_message_at: 9 } })).lastActiveAt).toBe(9);
    expect(threadState(thread("a", { updated: 5, summary: { first_user_text: null, last_assistant_text: null, last_message_at: null } })).lastActiveAt).toBe(5);
    expect(threadState(thread("a")).lastActiveAt).toBeNull();
  });
  it("is rendered as a relative age in the view", () => {
    const at = Date.now() - 3 * 3_600_000;
    const d = T(todo("1", { thread: "s1" }), ctx({ threadsById: { s1: thread("s1", { updated: at }) } }));
    expect(d.todo?.thread).toMatchObject({ id: "s1", label: "Idle, finished", activeAgo: "3 hours ago" });
  });
});

describe("headline and detail", () => {
  it("strips the Decide:/Approve:/Review: prefix", () => {
    expect(todoQuestion(todo("1", { title: "Decide: commit baselines in freddai + scout" })).headline).toBe("Commit baselines in freddai + scout");
    expect(todoQuestion(todo("1", { title: "Decision - which db" })).headline).toBe("Which db");
    expect(todoQuestion(todo("1", { title: "Approve: invoice" })).headline).toBe("Invoice");
    expect(todoQuestion(todo("1", { title: "Review: the diff" })).headline).toBe("The diff");
    expect(todoQuestion(todo("1", { title: "Decider is broken" })).headline).toBe("Decider is broken");
  });
  it("drops plumbing descriptions and keeps a real one in full", () => {
    expect(todoQuestion(todo("1", { title: "Decide: x", description: "Thread paused at DECISION NEEDED." })).detail).toBeNull();
    expect(todoQuestion(todo("1", { title: "T", description: "Thread finished with status done." })).detail).toBeNull();
    expect(todoQuestion(todo("1", { title: "T", description: "  " })).detail).toBeNull();
    expect(todoQuestion(todo("1", { title: "Same", description: "same" })).detail).toBeNull();
    expect(todoQuestion(todo("1", { title: "T", description: "First point. Second point.\nThird line." })).detail).toBe("First point. Second point.\nThird line.");
  });
  it("falls back to the description, then the thread's first message", () => {
    expect(todoQuestion(todo("1", { title: " ", description: "Do the thing. Then more." })).headline).toBe("Do the thing.");
    expect(todoQuestion(todo("1", { title: " ", description: null }), thread("s1")).headline).toBe("Original ask");
    expect(todoQuestion(todo("1", { title: "", description: null })).headline).toMatch(/no title or description/);
  });
});

describe("headline/detail when the title is a clipped copy of the description", () => {
  const desc = 'Fix the permission-request ("Approval needed") notification in the Freddai desktop app. Repo: /Users/someone/code/freddai. Check the phone card too.';
  it("uses the first sentence as headline and the rest as detail, never both the same", () => {
    const q = todoQuestion(todo("1", { title: 'Fix the permission-request ("Approval needed") notification in the Freddai desktop app. Repo: /Users…', description: desc }));
    expect(q.headline).toBe('Fix the permission-request ("Approval needed") notification in the Freddai desktop app.');
    expect(q.detail).toBe("Repo: /Users/someone/code/freddai. Check the phone card too.");
  });
  it("a stripped prefix capitalises the headline", () => {
    expect(todoQuestion(todo("1", { title: "Decide: commit baselines" })).headline).toBe("Commit baselines");
  });
  it("detail is null when nothing remains, and a long first sentence is clipped at a word", () => {
    expect(todoQuestion(todo("1", { title: "Fix the permission-request notification in the Freddai desktop app...", description: "Fix the permission-request notification in the Freddai desktop app." })).detail).toBeNull();
    const long = `${"word ".repeat(60)}end. More.`;
    const q = todoQuestion(todo("1", { title: `${"word ".repeat(20)}…`, description: long }));
    expect(q.headline.length).toBeLessThanOrEqual(161); expect(q.headline.endsWith("…")).toBe(true);
    expect(q.detail).toBeTruthy(); expect(q.detail).not.toBe(q.headline);
  });
  it("a short distinct title keeps its own headline", () => {
    expect(todoQuestion(todo("1", { title: "Fix login", description: "Fix login redirect. Add a test." })).headline).toBe("Fix login");
  });
});

describe("proposal view", () => {
  it("payload label per kind, linked to-do, thread brief", () => {
    const c = ctx({ todosById: { t1: todo("t1", { title: "Ship pricing" }) } });
    const m = describeWaiting({ type: "proposal", proposal: proposal({ tool: "freddai_send_message", todo_id: "t1", arguments: { thread: "s1", message: "Rebase first." } }) }, c);
    expect(m.payload).toEqual({ label: "Message to send", text: "Rebase first." });
    expect(m.forTodo).toBe("Ship pricing"); expect(m.brief?.label).toBe("Latest from the thread");
    expect(describeWaiting({ type: "proposal", proposal: proposal({ tool: "freddai_gmail_send", arguments: { to: "a@b.c", body: "Hi" } }) }, c).payload?.label).toBe("Email to send");
    expect(describeWaiting({ type: "proposal", proposal: proposal() }, c).payload).toEqual({ label: "Task to start", text: "Build pricing" });
    expect(describeWaiting({ type: "proposal", proposal: proposal({ tool: "freddai_save_schedule", arguments: {} }) }, c).payload).toBeNull();
  });
});

describe("threadBrief", () => {
  const full = { status: "DECISION NEEDED", decide: "- A\n- B", you_check: "Open the file", tldr: "Short summary" };
  it("precedence: decide > you_check > tldr > clipped last text", () => {
    expect(threadBrief(digest(full), "decision")).toEqual({ label: "What the thread is asking", text: "- A\n- B" });
    expect(threadBrief(digest(full), "review")).toEqual({ label: "What to check", text: "Open the file" });
    expect(threadBrief(digest({ tldr: "Short summary" }), "review")).toEqual({ label: "Latest from the thread", text: "Short summary" });
    expect(threadBrief(digest({}), "review")).toEqual({ label: "Latest from the thread", text: "The start of the last message…" });
    expect(threadBrief(thread("a"), "review")?.text).toBe("All done here.…");
    expect(threadBrief(thread("a", { summary: null }), "review")).toBeNull();
    expect(threadBrief(undefined, "review")).toBeNull();
  });
  it("a failed thread leads with why it failed, and never prints the old Last said line", () => {
    expect(threadBrief(thread("f", { status: "failed", error: "ECONNREFUSED" }), "review")).toEqual({ label: "Why it failed", text: "ECONNREFUSED" });
    expect(JSON.stringify(T(todo("1", { thread: "s1" })))).not.toContain("Last said");
  });
  it("threadSays exposes the digest status", () => {
    expect(threadSays(digest({ status: " DECISION NEEDED " }))).toBe("DECISION NEEDED");
    expect(threadSays(thread("a"))).toBeNull();
    expect(T(todo("1", { thread: "s1" }), ctx({ threadsById: { s1: digest({ status: "BLOCKED" }) } })).todo?.threadSays).toBe("BLOCKED");
  });
});

describe("deriveOptions", () => {
  it("reads bullets, numbers, letters and Option A:", () => {
    expect(deriveOptions("Pick one:\n- Commit now\n* Wait a week")).toEqual(["Commit now", "Wait a week"]);
    expect(deriveOptions("1. one\n2) two\n3. three")).toEqual(["one", "two", "three"]);
    expect(deriveOptions("(a) alpha\nb) beta")).toEqual(["alpha", "beta"]);
    expect(deriveOptions("Option A: keep it\nOption B: drop it")).toEqual(["keep it", "drop it"]);
  });
  it("needs 2 to 5 options and never splits an inline 'X or Y?'", () => {
    expect(deriveOptions("- only one")).toEqual([]);
    expect(deriveOptions("- 1\n- 2\n- 3\n- 4\n- 5\n- 6")).toEqual([]);
    expect(deriveOptions("Keep it or drop it?")).toEqual([]);
    expect(deriveOptions(null)).toEqual([]);
  });
  it("clips long options", () => {
    const [a] = deriveOptions(`- ${"x".repeat(300)}\n- b`);
    expect(a!.length).toBeLessThanOrEqual(120); expect(a!.endsWith("…")).toBe(true);
  });
});

describe("to-do view", () => {
  it("a decision to-do: pill, thread, brief, options", () => {
    const th = digest({ status: "DECISION NEEDED", decide: "- Commit baselines\n- Skip them" }, { id: "s1", title: "Scout merge", status: "done" });
    const d = T(todo("1", { title: "Decide: commit baselines?", description: "Thread paused at DECISION NEEDED.", thread: "s1" }), ctx({ threadsById: { s1: th } }));
    expect(d.tag).toBe("Decision needed");
    expect(d.todo).toMatchObject({ kind: "decision", pill: "Decision needed", headline: "Commit baselines?", detail: null, threadSays: null, options: ["Commit baselines", "Skip them"], checks: null });
    expect(d.todo?.thread).toMatchObject({ title: "Scout merge", label: "Idle, finished" });
    expect(d.todo?.brief).toBeNull(); // only options: they are the buttons
    expect(d.todo?.threadSays).toBeNull(); // the pill already says it
    expect(d.todo?.tips.yes).toBe("Mark it decided. The to-do is closed without sending anything to the thread.");
  });
  it("options are removed from the brief, the preamble stays; without options bullets read as •", () => {
    const withPre = digest({ decide: "Which baseline?\n\n\n- Commit both\n- Wait" }, { id: "s1", status: "done" });
    const d = T(todo("1", { title: "Baselines", thread: "s1" }), ctx({ threadsById: { s1: withPre } }));
    expect(d.todo?.options).toEqual(["Commit both", "Wait"]);
    expect(d.todo?.brief).toEqual({ label: "What the thread is asking", text: "Which baseline?" });
    const one = digest({ decide: "Should I go on?\n- only one" }, { id: "s1", status: "done" });
    expect(T(todo("1", { title: "Baselines", thread: "s1" }), ctx({ threadsById: { s1: one } })).todo?.brief?.text).toBe("Should I go on?\n• only one");
  });
  it("the thread-status chip shows only when it adds information", () => {
    const says = (kind: string, status: string) => T(todo("1", { title: kind === "decision" ? "Decide: x" : "Fix x", thread: "s1" }), ctx({ threadsById: { s1: digest({ status }, { id: "s1" }) } })).todo?.threadSays;
    expect(says("decision", "DECISION NEEDED")).toBeNull();
    expect(says("review", "DONE")).toBeNull(); expect(says("review", "NEEDS YOUR CHECK")).toBeNull();
    expect(says("review", "BLOCKED")).toBe("BLOCKED");
  });
  it("brief paragraphs collapse, and a lone ellipsis is attached to the last word (brief and detail)", () => {
    const th = digest({ tldr: "First.\n\n\nSecond." }, { id: "s1" });
    expect(T(todo("1", { thread: "s1" }), ctx({ threadsById: { s1: th } })).todo?.brief?.text).toBe("First.\nSecond.");
    const fb = thread("s1", { summary: { first_user_text: null, last_assistant_text: "Line one\n\nlast words\n", last_message_at: null } });
    expect(threadBrief(fb, "review")?.text).toBe("Line one\nlast words…");
    const d = T(todo("1", { title: "Fix thing", description: "Do the work now.\nMore text here\n…" }));
    expect(d.todo?.detail).toBe("Do the work now.\nMore text here…");
  });
  it("blank lines collapse in the detail and the proposal payload", () => {
    expect(T(todo("1", { title: "Fix thing", description: "para1\n\npara2" })).todo?.detail).toBe("para1\npara2");
    expect(describeWaiting({ type: "proposal", proposal: proposal({ tool: "freddai_send_message", arguments: { thread: "s1", message: "a\n\n\nb" } }) }, ctx()).payload?.text).toBe("a\nb");
  });
  it("the check tooltip stays 'done' for review kind", () => {
    expect(T(todo("1", { title: "Fix x", thread: "s1" })).todo?.tips.yes).toBe("Yes, it's done. The to-do is marked done.");
  });
  it("review pill, failed pill, checks line and tooltips", () => {
    const d = T(todo("1", { thread: "s1", verification: [{ requirement: "a", status: "met", evidence: null }, { requirement: "b", status: "missing", evidence: null }] }));
    expect(d).toMatchObject({ tag: "Result to review", tone: "ok", threadId: "s1", yesLabel: "Yes, it's done", dropLabel: "Drop it" });
    expect(d.todo?.tips).not.toHaveProperty("no");
    expect(d.todo?.checks).toBe("1 of 2 checks met"); expect(d.todo?.options).toEqual([]);
    expect(d.todo?.tips.drop).toBe("Drop it. It is removed from the list without being done.");
    const f = T(todo("2", { thread: "s3" }));
    expect(f.tag).toBe("Failed, please check"); expect(f.tone).toBe("bad"); expect(f.todo?.brief).toEqual({ label: "Why it failed", text: "ECONNREFUSED" });
  });
  it("replyMode: inline for idle/running, in_thread when waiting, none otherwise", () => {
    const c = (st: string) => ctx({ threadsById: { s1: digest({ decide: "- a\n- b" }, { id: "s1", status: st }) } });
    expect(T(todo("1", { thread: "s1" }), c("done")).todo?.replyMode).toBe("inline");
    expect(T(todo("1", { thread: "s1" }), c("running")).todo?.replyMode).toBe("inline");
    const w = T(todo("1", { thread: "s1" }), c("waiting")).todo!;
    expect(w.replyMode).toBe("in_thread"); expect(w.options).toEqual([]);
    expect(T(todo("1", { title: "Decide: x" })).todo?.replyMode).toBe("none");
    expect(T(todo("1", { thread: "s1" })).todo?.replyMode).toBe("none");
  });
  it("approval pill comes from the pending proposal", () => {
    const d = T(todo("1"), ctx({ proposalsByTodoId: { "1": proposal({ todo_id: "1" }) } }));
    expect(d.tag).toBe("Approval pending");
  });
  it("no thread", () => {
    const d = T(todo("8"));
    expect(d.threadId).toBeNull(); expect(d.todo?.thread).toMatchObject({ live: "missing", label: "No linked thread" }); expect(d.todo?.brief).toBeNull();
  });
  it("never shows raw null/undefined", () => {
    for (const d of [T(todo("1")), T(todo("2", { thread: "gone" })), P(proposal({ arguments: undefined as never }))]) expect(JSON.stringify(d)).not.toMatch(/undefined|"null"/);
  });
});

it("relativeAge", () => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  expect(relativeAge("2026-11-07T11:59:50Z", now)).toBe("just now");
  expect(relativeAge("2026-11-07T11:48:00Z", now)).toBe("12 min ago");
  expect(relativeAge("2026-11-07T10:00:00Z", now)).toBe("2 hours ago");
  expect(relativeAge("2026-11-05T12:00:00Z", now)).toBe("2 days ago");
  expect(relativeAge("garbage", now)).toBe(""); expect(relativeAge(null, now)).toBe("");
});

describe("ask and result for the card", () => {
  it("plainFirstLine takes the first heading/sentence and strips markdown", () => {
    expect(plainFirstLine("## Evidence\n- `freddai_mail_sources` shows it")).toBe("Evidence");
    expect(plainFirstLine("**Fix** the [redirect loop](http://x.y) in `auth`. Then add a test.")).toBe("Fix the redirect loop in auth.");
    expect(plainFirstLine("\n---\n- _Check_ the ***mail***")).toBe("Check the mail");
    expect(plainFirstLine("```\ncode\n```\nAfter fence")).toBe("After fence");
    expect(plainFirstLine("")).toBe("");
    expect(plainFirstLine(null)).toBe("");
  });
  it("extractThreadCard pulls PROOF (up to the next bold heading) and STATUS", () => {
    const text = "intro\n---\n**STATUS: NEEDS YOUR CHECK**\n\n**ASK**\n- a\n\n**PROOF**\n- one\n- two\n\n**YOU CHECK**\n- me";
    expect(extractThreadCard(text)).toEqual({ status: "NEEDS YOUR CHECK", proof: "- one\n- two" });
    expect(extractThreadCard("**PROOF**\nonly proof")).toEqual({ status: null, proof: "only proof" });
    expect(extractThreadCard("**STATUS: DONE**")).toEqual({ status: "DONE", proof: null });
    expect(extractThreadCard("plain **Done:** text")).toBeNull();
  });
  it("a to-do exposes the one-line ask, the whole ask, and the PROOF result with its STATUS", () => {
    const text = "**STATUS: DONE**\n\n**PROOF**\n- shipped\n\n**NEXT**\n- later";
    const d = T(todo("1", { title: "Evidence", description: "## Evidence\n- `x` y", thread: "s1" }), ctx({ threadsById: { s1: thread("s1", { summary: { first_user_text: "x", last_assistant_text: text } }) } }));
    expect(d.todo?.ask.short).toBe("Evidence");
    expect(d.todo?.ask.full).toContain("`x` y");
    expect(d.todo?.result).toEqual({ label: "Result", markdown: "- shipped", status: "DONE" });
    expect(d.todo?.thread.quiet).toBe(true);
  });
  it("without a thread card the whole latest text is the result; running threads are not quiet", () => {
    const d = T(todo("1", { thread: "s2" }), ctx({ threadsById: { s2: thread("s2", { status: "running", summary: { first_user_text: "x", last_assistant_text: "**Done:** mailbox\n\nmore" } }) } }));
    expect(d.todo?.result).toEqual({ label: "Result", markdown: "**Done:** mailbox\n\nmore", status: null });
    expect(d.todo?.thread.quiet).toBe(false);
  });
});

describe("user_question", () => {
  it("carries the question and forces the Decision needed badge", () => {
    const d = T(todo("q", { user_question: "  Ship the pricing page today?  ", thread: "s1" }));
    expect(d.todo?.userQuestion).toBe("Ship the pricing page today?");
    expect(d.todo?.kind).toBe("decision");
    expect(d.tag).toBe("Decision needed");
  });
  it("is null when absent or blank", () => {
    expect(T(todo("a")).todo?.userQuestion).toBeNull();
    expect(T(todo("b", { user_question: "   " })).todo?.userQuestion).toBeNull();
  });
});
