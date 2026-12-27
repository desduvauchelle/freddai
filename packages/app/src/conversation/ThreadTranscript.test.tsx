// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ThreadTranscript } from "./ThreadTranscript";
import { ThreadLinksContext } from "./ThreadLinksContext";
import { TodoPanel } from "./TodoList";
import { latestTodos } from "./todos";

const file = { id: "f1", name: "notes.txt", mime: "text/plain", bytes: 12, sha256: "x" };
afterEach(cleanup);

describe("ThreadTranscript", () => {
  it("omits legacy Claude login notices on arrival and reload without changing the transcript", () => {
    const messages = [
      { id: "q", role: "user", text: "Review the change" },
      { id: "login", role: "notice", text: "Billing · Claude Subscription · CLI login · Personal" },
      { id: "read", role: "tool", text: "Read a.ts" },
      { id: "read2", role: "tool", text: "Read b.ts" },
    ];
    const stored = JSON.stringify(messages);
    const live = render(<ThreadTranscript active messages={messages.slice(0, 1)} />);
    live.rerender(<ThreadTranscript active messages={messages.slice(0, 2)} />);
    expect(screen.queryByLabelText("Freddai notice")).toBeNull();
    live.rerender(<ThreadTranscript active messages={messages} />);
    expect(screen.getByText(/Tool activity · 2 calls/)).toBeTruthy();
    expect(screen.queryByText(/CLI login/)).toBeNull();
    expect(JSON.stringify(messages)).toEqual(stored);
    live.unmount();
    render(<ThreadTranscript messages={JSON.parse(stored)} />);
    expect(screen.queryByLabelText("Freddai notice")).toBeNull();
    expect(screen.getByText(/Tool activity · 2 calls/)).toBeTruthy();
  });

  it("keeps errors, route changes and quotes of a login notice visible", () => {
    const line = "Billing · Claude Subscription · CLI login · Work Team";
    render(<ThreadTranscript messages={[
      { id: "banner", role: "notice", text: line },
      { id: "error", role: "notice", text: "Usage recording failed. Check Claude billing." },
      { id: "change", role: "notice", text: "Billing · Claude API exhausted → Claude Subscription · Work Team. New thread only." },
      { id: "detail", role: "notice", text: line + "\nSign-in failed." },
      { id: "question", role: "user", text: line },
      { id: "answer", role: "assistant", text: line },
    ]} />);
    expect(screen.getAllByLabelText("Freddai notice")).toHaveLength(3);
    expect(screen.getByText(/Usage recording failed/)).toBeTruthy();
    expect(screen.getByText(/exhausted/)).toBeTruthy();
    expect(screen.getByText(/Sign-in failed/)).toBeTruthy();
    expect(screen.getByLabelText("Your message").textContent).toContain(line);
    expect(screen.getByLabelText("Assistant message").textContent).toContain(line);
  });

  it("renders user bubbles with attachments, assistant markdown and grouped tool activity", () => {
    const { container } = render(<ThreadTranscript messages={[
      { id: "1", role: "user", text: "Fix the bug", attachments: [file] },
      { id: "2", role: "assistant", text: "Here is **bold** and `code`." },
      { id: "3", role: "tool", text: "Bash ls" },
      { id: "4", role: "tool", text: "Read a.ts" },
    ]} />);
    const user = screen.getByLabelText("Your message");
    expect(user.className).toBe("chat-user");
    expect(user.textContent).toContain("Fix the bug");
    expect(user.querySelector(".attachment-chip")?.textContent).toBe("notes.txt");
    const assistant = screen.getByLabelText("Assistant message");
    expect(assistant.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelectorAll("details.tool-activity")).toHaveLength(1);
    expect(screen.getByText(/Tool activity · 2 calls/)).toBeTruthy();
    // No role labels on any density.
    expect(container.querySelector("article > small")).toBeNull();
  });

  it("draws only the spoken part of a voice-call reply in a bubble", () => {
    const { container, rerender } = render(<ThreadTranscript messages={[
      { id: "1", role: "user", text: "Is it done?" },
      { id: "2", role: "assistant", text: "Plain reply" },
      { id: "3", role: "assistant", text: "<spoken>Yes, it is done.</spoken>\n\nThe detail" },
    ]} />);
    const bubbles = container.querySelectorAll(".voice-reply-bubble");
    expect([...bubbles].map(b => b.textContent)).toEqual(["Yes, it is done."]);
    expect(container.textContent).toContain("The detail");
    expect(container.textContent).not.toContain("spoken>");
    rerender(<ThreadTranscript masterChief messages={[{ id: "4", role: "assistant", text: "<spoken>Chief here.</spoken>\n\nMore\n\n---\n\n**STATUS: DONE**\n\n**RESULT:** Shipped" }]} />);
    expect(container.querySelector(".voice-reply-bubble")?.textContent).toBe("Chief here.");
  });

  it("shows a spoken line once, streaming or finished, when the reply repeats it as text", () => {
    const count = (root: HTMLElement, value: string) => (root.textContent ?? "").split(value).length - 1;
    const line = "Okay, I've updated it.";
    const show = (text: string, active: boolean) => <ThreadTranscript active={active} messages={[{ id: "1", role: "user", text: "Update it" }, { id: "2", role: "assistant", text }]} />;
    for (const body of ["", `\n\n${line}`]) {
      const { container, rerender, unmount } = render(show(`<spoken>${line}</spoken>${body}`, true));
      expect(count(container, line)).toBe(1);
      rerender(show(`<spoken>${line}</spoken>${body}`, false));
      expect(count(container, line)).toBe(1);
      expect(container.querySelector(".voice-reply-bubble")?.textContent).toBe(line);
      unmount();
    }
    const { container } = render(show(`<spoken>${line}</spoken>\n\n${line}\n\nThe file is a.ts.`, false));
    expect(count(container, line)).toBe(1);
    expect(count(container, "The file is a.ts.")).toBe(1);
  });

  it("keeps plain text unboxed when a reply only mentions the spoken tag in code", () => {
    const { container } = render(<ThreadTranscript messages={[
      { id: "1", role: "assistant", text: "The `<spoken>` tag was missing. Nothing else changed." },
      { id: "2", role: "assistant", text: "<spoken>Real answer.</spoken>\n\nIt has a `<spoken>` extractor and more detail." },
    ]} />);
    expect([...container.querySelectorAll(".voice-reply-bubble")].map(b => b.textContent)).toEqual(["Real answer."]);
    expect([...container.querySelectorAll("code")].map(c => c.textContent)).toEqual(["<spoken>", "<spoken>"]);
  });

  it("resolves attachment references per message and flags unknown names", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = { ...file, id: "a1", name: "01.png", mime: "image/png" };
    const b = { ...file, id: "b1", name: "01.png", mime: "image/png" };
    render(<ThreadTranscript renderAttachmentImage={(f, alt) => <img data-attachment-id={f.id} alt={alt} src="x" />} messages={[
      { id: "1", role: "user", text: "![one](attachment:01.png)", attachments: [a] },
      { id: "2", role: "user", text: "![two](attachment:01.png) ![gone](attachment:07.png)", attachments: [b] },
    ]} />);
    expect(screen.getByAltText("one").getAttribute("data-attachment-id")).toBe("a1");
    expect(screen.getByAltText("two").getAttribute("data-attachment-id")).toBe("b1");
    expect(screen.getByRole("alert").textContent).toBe("Missing attachment: 07.png");
    expect(document.body.textContent).not.toContain("](attachment:");
    expect(warn).toHaveBeenCalledWith("[attachment-ref] missing attachment", { messageId: "2", name: "07.png", available: ["01.png"] });
    warn.mockRestore();
  });

  it("shows pending outgoing messages with their status line", () => {
    render(<ThreadTranscript messages={[]} pending={[{ id: "p1", text: "Queued thing", attachments: [file], status: "Queued on your Mac" }]} />);
    const pending = screen.getByLabelText("Your message");
    expect(pending.textContent).toContain("Queued thing");
    expect(pending.querySelector("[role=status]")?.textContent).toBe("Queued on your Mac");
  });

  it("applies the density attribute and renders trailing children", () => {
    const { container, rerender } = render(<ThreadTranscript messages={[]} density="compact"><p role="alert">Boom</p></ThreadTranscript>);
    expect(container.querySelector(".thread-transcript")?.getAttribute("data-density")).toBe("compact");
    expect(screen.getByRole("alert").textContent).toBe("Boom");
    rerender(<ThreadTranscript messages={[]} />);
    expect(container.querySelector(".thread-transcript")?.getAttribute("data-density")).toBe("comfortable");
  });
});

describe("ThreadTranscript background sub-agents", () => {
  it("keeps sub-agents beside their launch when later replies and pending messages arrive", () => {
    const messages = [
      { id: "u1", role: "user", text: "Build it" },
      { id: "launch", role: "tool", text: JSON.stringify({ type: "tool_use", id: "tu1", name: "Agent", input: { description: "Write docs" } }) },
      { id: "a1", role: "assistant", text: "Done building" },
      { id: "u2", role: "user", text: "Server is not running" },
    ];
    const tasks = [{ id: "agent1", tool_use_id: "tu1", description: "Write docs", status: "running" }];
    const { container, rerender } = render(<ThreadTranscript messages={messages} tasks={tasks} pending={[{ id: "p", text: "Another reply" }]} />);
    const order = () => [...container.querySelector(".thread-transcript")!.children].map(el => el.textContent);
    expect(order().findIndex(t => t?.includes("Write docs"))).toBeLessThan(order().findIndex(t => t === "Done building"));
    rerender(<ThreadTranscript messages={messages} tasks={[{ ...tasks[0], status: "completed" }]} />);
    expect(order().findIndex(t => t?.includes("Completed"))).toBeLessThan(order().findIndex(t => t === "Server is not running"));
  });

  it("restores separate launch groups in compact threads without duplicating or hiding unmatched tasks", () => {
    const launch = (id: string) => ({ id, role: "tool", text: JSON.stringify({ type: "tool_use", id, name: "Agent" }) });
    const { container } = render(<ThreadTranscript density="compact" messages={[
      launch("first"), { id: "reply", role: "user", text: "Next request" }, launch("second"),
      { id: "end", role: "assistant", text: "Finished" },
    ]} tasks={[
      { id: "a", tool_use_id: "first", description: "First agent", status: "completed" },
      { id: "b", tool_use_id: "second", description: "Second agent", status: "running" },
      { id: "legacy", description: "Legacy agent", status: "stopped" },
    ]} />);
    const children = [...container.querySelector(".thread-transcript")!.children];
    expect(children.map(el => el.className)).toEqual(["tool-activity", "background-tasks", "chat-user", "tool-activity", "background-tasks", "chat-assistant", "background-tasks"]);
    expect(children[1].textContent).toContain("First agent");
    expect(children[4].textContent).toContain("Second agent");
    expect(container.querySelectorAll(".background-tasks li")).toHaveLength(3);
    expect(container.querySelector("details .background-tasks")).toBeNull();
  });

  it("drops finished tasks whose launch is outside the loaded transcript but keeps running and legacy ones at the bottom", () => {
    const messages = [{ id: "u1", role: "user", text: "Recent request" }, { id: "a1", role: "assistant", text: "Recent reply" }];
    const { container } = render(<ThreadTranscript messages={messages} tasks={[
      { id: "old", tool_use_id: "gone1", description: "Old finished agent", status: "completed" },
      { id: "oldf", tool_use_id: "gone2", description: "Old failed agent", status: "failed" },
      { id: "live", tool_use_id: "gone3", description: "Live agent", status: "running" },
      { id: "legacy", description: "Legacy agent", status: "stopped" },
    ]} />);
    const rows = [...container.querySelectorAll(".background-tasks li")].map(li => li.textContent);
    expect(rows).toHaveLength(2);
    expect(rows.some(t => t?.includes("Live agent"))).toBe(true);
    expect(rows.some(t => t?.includes("Legacy agent"))).toBe(true);
    expect(container.textContent).not.toContain("Old finished agent");
    expect(container.textContent).not.toContain("Old failed agent");
  });

  it("shows each sub-agent as its own visible row with live status, outside tool activity", () => {
    const { container, rerender } = render(<ThreadTranscript messages={[{ id: "t", role: "tool", text: "Agent call" }]} tasks={[
      { id: "a", description: "Show subagents", kind: "general-purpose", status: "running" },
      { id: "b", description: "Write tests", status: "failed", summary: "Agent process ended" },
    ]} />);
    const rows = container.querySelectorAll(".background-tasks li");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Show subagents");
    expect(rows[0].textContent).toContain("general-purpose");
    expect(rows[0].textContent).toContain("Running");
    expect(rows[1].textContent).toContain("Failed");
    expect(screen.getByText("1 of 2 sub-agents running")).toBeTruthy();
    expect(container.querySelector("details .background-tasks")).toBeNull();
    rerender(<ThreadTranscript messages={[]} tasks={[{ id: "a", description: "Show subagents", status: "completed" }]} />);
    expect(container.querySelector(".background-tasks li")?.textContent).toContain("Completed");
    rerender(<ThreadTranscript messages={[]} />);
    expect(container.querySelector(".background-tasks")).toBeNull();
  });

  it("shows a running background command as a waiting line and not as a sub-agent", () => {
    const { container, rerender } = render(<ThreadTranscript messages={[]} tasks={[{ id: "ba3", description: "Wait for the audit run", kind: "bash", status: "running" }]} />);
    expect(container.querySelector(".background-tasks li")?.textContent).toContain("Waiting on background command: Wait for the audit run");
    expect(screen.getByText("Background commands")).toBeTruthy();
    expect(container.textContent).not.toContain("sub-agent");
    rerender(<ThreadTranscript messages={[]} tasks={[{ id: "ba3", description: "Wait for the audit run", kind: "bash", status: "completed" }]} />);
    expect(container.querySelector(".background-tasks li")?.textContent).not.toContain("Waiting on");
    expect(container.querySelector(".background-tasks li")?.textContent).toContain("Completed");
  });
});

const todoCall = (todos: unknown[]) => JSON.stringify({ type: "tool_use", name: "TodoWrite", input: { todos } });
const todos = [
  { content: "Read code", status: "completed", activeForm: "Reading code" },
  { content: "Write fix", status: "in_progress", activeForm: "Writing fix" },
  { content: "Run tests", status: "pending", activeForm: "Running tests" },
];

describe("ThreadTranscript reasoning", () => {
  it("shows thinking collapsed, live while active and last, then settles", () => {
    const messages = [{ id: "r", role: "reasoning", text: "Weighing options" }];
    const { container, rerender } = render(<ThreadTranscript messages={messages} active />);
    const block = container.querySelector("details.reasoning-block") as HTMLDetailsElement;
    expect(block.open).toBe(false);
    expect(block.querySelector("summary")?.textContent).toBe("Thinking…");
    expect(block.textContent).toContain("Weighing options");
    rerender(<ThreadTranscript messages={[...messages, { id: "a", role: "assistant", text: "Done" }]} active />);
    expect(container.querySelector(".reasoning-block summary")?.textContent).toMatch(/^Thought( for \d+s)?$/);
    expect(container.querySelector(".reasoning-block")?.getAttribute("data-live")).toBe("false");
  });
  it("hides empty reasoning", () => {
    const { container } = render(<ThreadTranscript messages={[{ id: "r", role: "reasoning", text: "  " }]} />);
    expect(container.querySelector(".reasoning-block")).toBeNull();
  });
});

describe("todo list", () => {
  it("renders the TodoWrite tool row as a checklist instead of raw JSON", async () => {
    const { container } = render(<ThreadTranscript messages={[{ id: "t", role: "tool", text: todoCall(todos) }]} />);
    const group = container.querySelector<HTMLDetailsElement>("details.tool-activity")!;
    group.open = true; fireEvent(group, new Event("toggle"));
    const summary = await screen.findByText("Call 1 · Task list");
    const call = summary.closest("details")!;
    call.open = true; fireEvent(call, new Event("toggle"));
    await waitFor(() => expect(container.querySelectorAll(".tool-activity-call .todo-list li")).toHaveLength(3));
    const items = container.querySelectorAll(".tool-activity-call .todo-list li");
    expect(items).toHaveLength(3);
    expect(items[0].getAttribute("data-status")).toBe("completed");
    expect(items[1].textContent).toBe("Writing fix");
    expect(container.querySelector(".tool-activity-call pre")).toBeNull();
  });
  it("pins the latest todo state, shows progress, and hides once finished and idle", () => {
    const first = { id: "t1", role: "tool", text: todoCall([{ content: "Read code", status: "pending", activeForm: "Reading code" }]) };
    const latest = { id: "t2", role: "tool", text: todoCall(todos) };
    expect(latestTodos([first, latest, { id: "x", role: "tool", text: "Bash ls" }])).toHaveLength(3);
    const { container, rerender } = render(<TodoPanel messages={[first, latest]} active />);
    expect(container.querySelector(".todo-panel summary")?.textContent).toContain("Tasks · 1/3 done");
    expect(container.querySelector(".todo-panel summary small")?.textContent).toBe("Writing fix");
    const done = { id: "t3", role: "tool", text: todoCall(todos.map(t => ({ ...t, status: "completed" }))) };
    rerender(<TodoPanel messages={[first, latest, done]} active={false} />);
    expect(container.querySelector(".todo-panel")).toBeNull();
    rerender(<TodoPanel messages={[{ id: "n", role: "tool", text: "not json" }]} active />);
    expect(container.querySelector(".todo-panel")).toBeNull();
  });
});

describe("ThreadTranscript system notices", () => {
  it.each(['comfortable', 'compact'] as const)("keeps internal check-ins out of the %s conversation", density => {
    const messages = [
      { id: 'hb', role: 'user', text: 'Heartbeat (scheduled check-in, not a user message). Review.' },
      { id: 'due', role: 'user', text: 'Due notice (not a user message): review to-dos.' },
      { id: 'wake', role: 'user', text: 'Delegated notice (not a user message): thread finished.' },
      { id: 'old', role: 'user', text: 'Delegated thread Task (id) in project Project finished with status done. Do a light review.' },
      { id: 'user', role: 'user', text: 'Continue' },
      { id: 'reply', role: 'assistant', text: 'Your requested task is complete.' },
    ];
    const { container } = render(<ThreadTranscript messages={messages} density={density} />);
    expect(container.querySelectorAll('article')).toHaveLength(2);
    expect(screen.getByText('Continue')).toBeTruthy();
    expect(screen.getByText('Your requested task is complete.')).toBeTruthy();
    expect(container.textContent).not.toContain('Review');
  });
  it("hides historical completion notices without hiding user messages", () => {
    const text = "Light notice (not a user message): these threads finished since the last notice.\n- Fix the thing (2d67414b-1111-4222-8333-444455556666) ended done";
    const { container } = render(<ThreadTranscript messages={[{ id: "n1", role: "user", text }, { id: "u1", role: "user", text: "hello" }]} />);
    const note = container.querySelector(".completion-card");
    expect(note).toBeNull();
    expect(container.textContent).not.toContain("Fix the thing");
    expect(container.querySelectorAll(".chat-user")).toHaveLength(1);
    expect(container.textContent).not.toContain("2d67414b");
  });
});

it("opens a child thread and follows its activity while the parent remains mounted", () => {
  const child = { id: "agent", description: "Inspect layout", status: "running" };
  const { rerender } = render(<ThreadTranscript messages={[]} tasks={[child]} />);
  fireEvent.click(screen.getByRole("button", { name: "Open sub-agent thread: Inspect layout" }));
  expect(screen.getByRole("dialog").textContent).toContain("No activity received yet.");
  rerender(<ThreadTranscript messages={[]} tasks={[{ ...child, activity: ["Using Read"], summary: "Finished review", status: "completed" }]} />);
  expect(screen.getByRole("dialog").textContent).toContain("Finished review");
  expect(screen.getByRole("dialog").textContent).toContain("Using Read");
});

describe("ThreadTranscript host report-back messages", () => {
    const rb = (state: string, mode: string, text: string, id = "report-back-t1-w1:1") => ({ id, role: "assistant", origin: "host", at: 1, text, report_back: { kind: "report_back" as const, thread: "w1", todo: "t1", mode, state } });
    const link = "freddai://thread/w1";
    const openThread = vi.fn();
    afterEach(() => openThread.mockClear());
    it.each([
      ["result/done", rb("done", "result", `Supplier reply draft finished.\nDraft is ready for review.\n${link}`), "Report", "Draft is ready for review."],
      ["status/done", rb("done", "status", `Landing page flow check is ready in its thread.\n${link}`), "Report", "Landing page flow check is ready in its thread."],
      ["failed", rb("failed", "result", `Import check failed.\n${link}`), "Failed", "Import check failed."],
      ["interrupted", rb("interrupted", "result", `Import check is interrupted; no result yet.\n${link}`), "Waiting on this", "is interrupted; no result yet."],
      ["expired", rb("expired", "result", `Import check: still no result after 70 minutes. I stopped checking automatically.\n${link}`), "Overdue", "still no result after 70 minutes"],
    ])("renders %s once with label, text and thread link", (_n, message, label, text) => {
      const { container } = render(<ThreadLinksContext.Provider value={{ openThread, threadInfo: () => ({ title: "Worker", status: "done" }) }}><ThreadTranscript messages={[message]} /></ThreadLinksContext.Provider>);
      const articles = screen.getAllByLabelText("Assistant message");
      expect(articles).toHaveLength(1);
      expect(container.querySelectorAll(".report-back-label")).toHaveLength(1);
      expect(articles[0].querySelector(".report-back-label")?.textContent).toBe(label);
      expect(articles[0].textContent).toContain(text);
      const chip = articles[0].querySelectorAll("button.thread-chip");
      expect(chip).toHaveLength(1);
      fireEvent.click(chip[0]);
      expect(openThread).toHaveBeenCalledWith("w1");
      expect(articles[0].textContent).not.toContain("freddai://");
      expect(articles[0].textContent?.replace(label, "")).not.toMatch(/digest|undefined/);
    });
    it("status mode shows nothing beyond its text and label", () => {
      render(<ThreadTranscript messages={[rb("done", "status", `Landing page flow check is ready in its thread.\n${link}`)]} />);
      const body = screen.getByLabelText("Assistant message").textContent ?? "";
      expect(body.startsWith("Report")).toBe(true);
      expect(body).toContain("Landing page flow check is ready in its thread.");
      expect(body.length).toBeLessThan("ReportLanding page flow check is ready in its thread.".length + 60);
    });
    it("hides report-check and wake notices, and labels only report-back messages", () => {
      const { container } = render(<ThreadTranscript messages={[
        { id: "u1", role: "user", origin: "host", text: "Report-back check (host notice, not a user message): \"X\" (thread w1) is still running 12 minutes after you asked it for the user." },
        { id: "u2", role: "user", origin: "host", text: "Delegated notice (not a user message): these threads finished.\n- X (thread w1): done" },
        { id: "a1", role: "assistant", text: "Plain reply" },
      ]} />);
      expect(screen.queryByLabelText("Your message")).toBeNull();
      expect(container.textContent).not.toContain("Report-back check");
      expect(container.textContent).not.toContain("Delegated notice");
      expect(screen.getAllByLabelText("Assistant message")).toHaveLength(1);
      expect(container.querySelector(".report-back-label")).toBeNull();
    });
  });
