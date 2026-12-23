import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Permission } from "./AgentRequest";
import { ApprovalContext, approvalThreadContext } from "./ApprovalContext";
import type { Session } from "./types";
afterEach(cleanup);
const pending = { id: "mcp-42", method: "mcpServer/elicitation/request", params: { serverName: "Freddai", mode: "form", message: "Approve LiveCase task?", requestedSchema: { type: "object", required: ["approved"], properties: { approved: { type: "boolean", title: "Approve task" } } } } };
it("shows the MCP message and submits typed input only after a decision", async () => {
  const onReply = vi.fn();
  render(<Permission pending={pending} provider="codex" onReply={onReply} />);
  expect(screen.getByText("Approve LiveCase task?")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect(onReply).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Approve task"), { target: { value: "true" } });
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect(onReply).toHaveBeenCalledWith(true, { approved: true });
});
it("allows declining without completing a form", () => {
  const onReply = vi.fn();
  render(<Permission pending={pending} provider="codex" onReply={onReply} />);
  fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  expect(onReply).toHaveBeenCalledWith(false, {});
});
it("labels a request carried over a restart and says answering resumes the agent", () => {
  const onReply = vi.fn();
  const carried = { type: "control_request", request_id: "old-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf build" } }, freddai: { asked_at: 1, carried_over: { at: 2 } } };
  render(<Permission pending={carried} provider="claude" onReply={onReply} />);
  expect(screen.getByRole("note").textContent).toContain("Asked before Freddai restarted");
  fireEvent.click(screen.getByRole("button", { name: "Allow and resume" }));
  expect(onReply).toHaveBeenCalledWith(true, {});
});
it("lists Allow once, Decline, then the Allow for this session text button, and sends the session scope", () => {
  const onReply = vi.fn();
  const command = { id: 7, method: "item/commandExecution/requestApproval", params: { command: "/bin/zsh -lc 'ls'", cwd: "/tmp" } };
  render(<Permission pending={command} provider="codex" onReply={onReply} />);
  const labels = screen.getAllByRole("button").map(b => b.getAttribute("aria-label") ?? b.textContent).filter(t => ["Allow once", "Allow for this session", "Decline"].includes(t ?? ""));
  expect(labels).toEqual(["Allow once", "Decline", "Allow for this session"]);
  fireEvent.click(screen.getByRole("button", { name: "Allow for this session" }));
  expect(onReply).toHaveBeenCalledWith(true, {}, "session");
});
it("never offers a session grant for questions or restart-carried requests", () => {
  const question = { type: "control_request", request_id: "q", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "A" }] }] } } };
  const { unmount } = render(<Permission pending={question} provider="claude" onReply={vi.fn()} />);
  expect(screen.queryByText("Allow for this session")).toBeNull();
  unmount();
  const carried = { type: "control_request", request_id: "old", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} }, freddai: { asked_at: 1, carried_over: { at: 2 } } };
  render(<Permission pending={carried} provider="claude" onReply={vi.fn()} />);
  expect(screen.queryByText("Allow for this session")).toBeNull();
});

const computerApproval = {
  id: 92,
  method: "mcpServer/elicitation/request",
  params: {
    serverName: "freddai_computer",
    _meta: { codex_approval_kind: "mcp_tool_call" },
  },
};
it("shows which server the grant covers and keeps review open on a rejected scope", async () => {
  const onReply = vi.fn().mockRejectedValueOnce(new Error("Session approval expired."));
  render(<Permission pending={computerApproval} provider="codex" onReply={onReply} />);
  expect(screen.getByRole("note").textContent).toContain("later tool approvals from freddai_computer");
  fireEvent.click(screen.getByRole("button", { name: "Allow for this session" }));
  expect(onReply).toHaveBeenCalledWith(true, {}, "session");
  expect((await screen.findByRole("alert")).textContent).toBe("Session approval expired.");
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect(onReply).toHaveBeenLastCalledWith(true, {});
});
it("shows the Scout safeguard title and exact details by default instead of the generic reason", () => {
  const details = "Account: me@x.com\nChannel: #general\nText: hello\n  indented";
  const held = { ...computerApproval, freddai: { safeguard: { title: "Slack: post message in account me@x.com", details } } };
  render(<Permission pending={held} provider="codex" onReply={vi.fn()} />);
  expect(screen.getByText("Held by Scout: waiting for your OK")).toBeTruthy();
  expect(screen.getByText("Slack: post message in account me@x.com").tagName).toBe("STRONG");
  const pre = screen.getByText((_, el) => el?.tagName === "PRE" && el.textContent === details);
  expect(pre).toBeTruthy();
  expect(pre.closest("details")).toBeNull();
  expect(screen.queryByText("The agent needs your permission to continue.")).toBeNull();
});
it("explains and disables a scope the host cannot honor", () => {
  const pending = { ...computerApproval, freddai: { session_scope_unavailable: "Restricted runs only allow one request at a time." } };
  const onReply = vi.fn();
  render(<Permission pending={pending} provider="codex" onReply={onReply} />);
  expect(screen.getByRole("note").textContent).toBe(pending.freddai.session_scope_unavailable);
  expect((screen.getByRole("button", { name: "Allow for this session" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect(onReply).toHaveBeenCalledWith(true, {});
});
it("Allow once and Decline are icon-only buttons with accessible names; the session grant stays text", () => {
  const onReply = vi.fn();
  const command = { id: 7, method: "item/commandExecution/requestApproval", params: { command: "ls", cwd: "/tmp" } };
  render(<Permission pending={command} provider="codex" onReply={onReply} />);
  const allow = screen.getByRole("button", { name: "Allow once" });
  const decline = screen.getByRole("button", { name: "Decline" });
  expect(allow.textContent).toBe("");
  expect(decline.textContent).toBe("");
  expect(allow.querySelector("svg")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Allow for this session" }).textContent).toBe("Allow for this session");
  fireEvent.click(allow);
  expect(onReply).toHaveBeenLastCalledWith(true, {});
});
it("Decline icon button replies false", () => {
  const onReply = vi.fn();
  const command = { id: 7, method: "item/commandExecution/requestApproval", params: { command: "ls", cwd: "/tmp" } };
  render(<Permission pending={command} provider="codex" onReply={onReply} />);
  fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  expect(onReply).toHaveBeenLastCalledWith(false, {});
});

const bash = (command: string, extra: Record<string, unknown> = {}) => ({ type: "control_request", request_id: "b1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command, ...extra } } });
const session = (messages: { role: string; text: string }[], summary?: Session["summary"]) => ({ id: "t", project: "p", account: "a", title: "Fix build", status: "waiting", updated: 1, provider_id: null, error: null, pending: null, messages: messages.map((m, i) => ({ id: String(i), ...m })), summary }) as Session;
it("shows project, doing-now and why rows, and omits the why row when nothing is available", () => {
  const withWhy = approvalThreadContext(session([{ role: "assistant", text: "Fixing the failing build. I need to clear the cache first." }]));
  const { unmount } = render(<ApprovalContext title="Fix build" projectName="Freddai" {...withWhy} />);
  expect(screen.getByTestId("approval-project").textContent).toBe("Freddai");
  expect(screen.getByTestId("approval-doing-now").textContent).toBe("Fixing the failing build.");
  expect(screen.getByTestId("approval-why").textContent).toBe("I need to clear the cache first.");
  unmount();
  const single = approvalThreadContext(session([{ role: "assistant", text: "Fixing the failing build." }]));
  render(<ApprovalContext projectName="Freddai" {...single} />);
  expect(screen.queryByTestId("approval-why")).toBeNull();
});
it("prefers the request's own reason for why, and falls back to the host digest for unloaded threads", () => {
  expect(approvalThreadContext(session([], { message_count: 1, user_message_count: 0, first_user_text: null, last_assistant_text: "Running tests.", last_message_at: 1 }), "Clean the output folder")).toEqual({ doingNow: "Running tests.", why: "Clean the output folder" });
  expect(approvalThreadContext(session([]))).toEqual({ doingNow: null, why: null });
});
it("Permission with context drops the generic reason line and puts every action on one row", () => {
  const onOpenThread = vi.fn();
  const { container } = render(<Permission pending={bash("ls")} provider="claude" onReply={vi.fn()} context={<ApprovalContext projectName="Freddai" doingNow="Listing files." why={null} />} onOpenThread={onOpenThread} />);
  expect(screen.queryByText("The agent needs your permission to continue.")).toBeNull();
  expect(screen.getByTestId("approval-doing-now")).toBeTruthy();
  const row = container.querySelector(".approval-actions")!;
  expect([...row.querySelectorAll("button")].map(b => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Allow once", "Decline", "Open thread", "Allow for this session"]);
  fireEvent.click(screen.getByRole("button", { name: "Open thread" }));
  expect(onOpenThread).toHaveBeenCalled();
});
it("collapses a long command behind a Show more toggle", () => {
  const long = Array.from({ length: 8 }, (_, i) => `echo line-${i}`).join("\n");
  render(<Permission pending={bash(long)} provider="claude" onReply={vi.fn()} />);
  const toggle = screen.getByRole("button", { name: "Show more" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
});
it("short commands have no toggle", () => {
  render(<Permission pending={bash("ls")} provider="claude" onReply={vi.fn()} />);
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});
it("labels the session grant as a schedule grant on a scheduled run and says it covers later runs", async () => {
  const onReply = vi.fn();
  const request = { type: "control_request", request_id: "s-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } }, freddai: { session_scope_unavailable: null, schedule_scope: true } };
  render(<Permission pending={request} provider="claude" onReply={onReply} />);
  expect(screen.queryByRole("button", { name: "Allow for this session" })).toBeNull();
  const button = screen.getByRole("button", { name: "Allow for this schedule" });
  expect(button.getAttribute("title")).toContain("future runs");
  expect(button.getAttribute("title")).toContain("prompt changes");
  fireEvent.click(button);
  expect(onReply).toHaveBeenCalledWith(true, {}, "session");
  expect((await screen.findByRole("status")).textContent).toContain("Allowed for this schedule");
});
it("keeps the session wording when the thread is not a schedule run", () => {
  const request = { type: "control_request", request_id: "s-2", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } }, freddai: { session_scope_unavailable: null } };
  render(<Permission pending={request} provider="claude" onReply={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Allow for this session" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Allow for this schedule" })).toBeNull();
});
