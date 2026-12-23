import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MessageQueue } from "./MessageQueue";
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(cleanup);
const queue = { session: "t", paused: false, error: null, messages: [{ id: "q1", prompt: "Change direction", options: { attachments: ["file"] } }] };
it("offers steer, edit, and delete for a queued message", async () => {
  const onAction = vi.fn();
  render(<MessageQueue queue={queue} active disabled={false} canSteer onAction={onAction}/>);
  expect(screen.getAllByRole("button")).toHaveLength(3);
  expect(screen.queryByText(/Clear/)).toBeNull();
  expect(screen.getAllByRole("button").map(b => b.getAttribute("aria-label"))).toEqual(["Steer instead", "Edit queued message", "Delete queued message: Change direction"]);
  expect(screen.getAllByRole("button").map(b => b.textContent?.trim())).toEqual(["", "", ""]);
  const steer = screen.getByRole("button", { name: "Steer instead" });
  expect(steer.title).toBe("Steer now");
  expect(steer.querySelector("svg.lucide-arrow-up")).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Interrupt and run this now" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
  const editor = screen.getByRole("textbox", { name: "Edit queued message" });
  await userEvent.clear(editor);
  await userEvent.type(editor, "Revised direction");
  await userEvent.click(screen.getByRole("button", { name: "Save queued message" }));
  expect(onAction).toHaveBeenCalledWith("edit", "q1", "Revised direction");
  await userEvent.click(screen.getByRole("button", { name: "Steer instead" }));
  expect(onAction).toHaveBeenCalledWith("steer", "q1");
});
it("lets an idle paused queue send without requiring steering support", async () => {
  const onAction = vi.fn();
  render(<MessageQueue queue={{ ...queue, paused: true }} active={false} disabled={false} canSteer={false} onAction={onAction}/>);
  expect(screen.getByRole("status").textContent).toContain("Paused");
  await userEvent.click(screen.getByRole("button", { name: "Send now" }));
  expect(onAction).toHaveBeenCalledWith("resume", undefined);
});

it("shows a visible Resume button on a paused queue and shows the queue error", async () => {
  const onAction = vi.fn();
  const { rerender } = render(<MessageQueue queue={{ ...queue, paused: true, error: "Project not found" }} active={false} disabled canSteer={false} onAction={onAction}/>);
  expect(screen.getByRole("alert").textContent).toContain("Project not found");
  await userEvent.click(screen.getByRole("button", { name: "Resume" }));
  expect(onAction).toHaveBeenCalledWith("resume");
  rerender(<MessageQueue queue={{ ...queue, paused: true }} active disabled={false} canSteer onAction={onAction}/>);
  expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(true);
  rerender(<MessageQueue queue={queue} active={false} disabled={false} canSteer onAction={onAction}/>);
  expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
});

it("retains unsaved edits on failure and lets Cancel restore the preview", async () => {
  const onAction = vi.fn().mockResolvedValue(undefined);
  render(<MessageQueue queue={queue} active disabled={false} canSteer onAction={onAction}/>);
  await userEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
  const editor = screen.getByRole("textbox", { name: "Edit queued message" }) as HTMLTextAreaElement;
  await userEvent.clear(editor); await userEvent.type(editor, "Keep this draft");
  await userEvent.click(screen.getByRole("button", { name: "Save queued message" }));
  expect(editor.value).toBe("Keep this draft");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(onAction).toHaveBeenCalledTimes(1);
});
it("hides background wakes while preserving queued user messages", () => {
  const messages = [
    { id: "commander-heartbeat-1", prompt: "Heartbeat (scheduled check-in, not a user message). Review stuff.", options: {} },
    { id: "commander-wake-1", prompt: "Delegated thread finished", options: {} },
    { id: "commander-completions-1", prompt: "Legacy completion", options: {} },
  ];
  const { container, rerender } = render(<MessageQueue queue={{ ...queue, messages }} active disabled={false} canSteer onAction={vi.fn()}/>);
  expect(container.textContent).toBe("");
  rerender(<MessageQueue queue={{ ...queue, messages: [...messages, ...queue.messages] }} active disabled={false} canSteer onAction={vi.fn()}/>);
  expect(screen.getByText("Change direction")).toBeTruthy();
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
});

it("strips the voice suffix with a badge and shows delete errors", async () => {
  const onAction = vi.fn().mockRejectedValueOnce(new Error("boom"));
  const voice = { ...queue, messages: [
    { id: "a", prompt: "hello there\n\n<voice-call>Live voice call. Start</voice-call>", options: {} },
    { id: "b", prompt: "second", options: {} }] };
  render(<MessageQueue queue={{ ...voice, error: "queue broke" }} active disabled canSteer onAction={onAction}/>);
  expect(screen.getByText("voice")).toBeTruthy();
  expect(screen.queryByText(/Live voice call/)).toBeNull();
  expect(screen.queryByRole("button", { name: /Clear all/ })).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe("queue broke");
  await userEvent.click(screen.getByRole("button", { name: /^Delete queued message: hello there/ }));
  expect(onAction).toHaveBeenCalledWith("delete", "a");
  expect(screen.getByRole("alert").textContent).toContain("boom");
});

it("keeps a removed row mounted as inert while it animates out, then unmounts it", () => {
  vi.useFakeTimers();
  try {
    const two = { ...queue, messages: [{ id: "a", prompt: "first", options: {} }, { id: "b", prompt: "second", options: {} }] };
    const { container, rerender } = render(<MessageQueue queue={two} active disabled={false} canSteer onAction={vi.fn()}/>);
    rerender(<MessageQueue queue={{ ...two, messages: [two.messages[1]] }} active disabled={false} canSteer onAction={vi.fn()}/>);
    const leaving = container.querySelector("li.message-queue-leaving") as HTMLElement;
    expect(leaving.textContent).toContain("first");
    expect(leaving.getAttribute("aria-hidden")).toBe("true");
    expect([...leaving.querySelectorAll("button")].every(b => b.disabled)).toBe(true);
    act(() => { vi.advanceTimersByTime(200); });
    expect(container.querySelector("li.message-queue-leaving")).toBeNull();
    expect(container.querySelectorAll("li")).toHaveLength(1);
    rerender(<MessageQueue queue={{ ...two, messages: [] }} active disabled={false} canSteer onAction={vi.fn()}/>);
    expect(container.querySelector("section.message-queue-leaving")).not.toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(container.innerHTML).toBe("");
  } finally { vi.useRealTimers(); }
});
it("offers other accounts next to an Account not found error and resumes on the chosen one", async () => {
  const onAction = vi.fn().mockResolvedValue(undefined);
  const accounts = [{ id: "a1", label: "Claude · One" }, { id: "a2", label: "Codex · Two" }];
  const { rerender } = render(<MessageQueue queue={{ ...queue, paused: true, error: "Account not found" }} active={false} disabled={false} canSteer={false} accounts={accounts} onAction={onAction}/>);
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Try a different account" }), "a2");
  expect(onAction).toHaveBeenCalledWith("resume", "a2");
  rerender(<MessageQueue queue={{ ...queue, paused: true, error: "Project not found" }} active={false} disabled={false} canSteer={false} accounts={accounts} onAction={onAction}/>);
  expect(screen.queryByRole("combobox")).toBeNull();
});

const three = { session: "t", paused: false, error: null, messages: ["q1", "q2", "q3"].map(id => ({ id, prompt: `Message ${id}`, options: {} })) };
/** jsdom has no layout: give each row a distinct vertical position so dnd-kit's keyboard coordinates can order them. */
function stubRowLayout() {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const rows = Array.from(document.querySelectorAll("li"));
    const index = this.tagName === "LI" ? rows.indexOf(this as HTMLLIElement) : Math.max(0, rows.indexOf(this.closest("li") as HTMLLIElement));
    return { x: 0, y: index * 40, top: index * 40, bottom: index * 40 + 40, left: 0, right: 300, width: 300, height: 40, toJSON() {} } as DOMRect;
  });
}

it("renders drag handles only when onMove is provided", () => {
  const { rerender } = render(<MessageQueue queue={three} active disabled={false} canSteer onAction={vi.fn()}/>);
  expect(screen.queryByRole("button", { name: "Reorder queued message" })).toBeNull();
  rerender(<MessageQueue queue={three} active disabled={false} canSteer onAction={vi.fn()} onMove={vi.fn()}/>);
  expect(screen.getAllByRole("button", { name: "Reorder queued message" })).toHaveLength(3);
});

it("reorders with the keyboard while a turn is running and reports the id it now sits before", async () => {
  const spy = stubRowLayout();
  const onMove = vi.fn().mockResolvedValue(undefined);
  render(<MessageQueue queue={three} active disabled canSteer onAction={vi.fn()} onMove={onMove}/>);
  screen.getAllByRole("button", { name: "Reorder queued message" })[0].focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowDown}");
  await userEvent.keyboard(" ");
  await vi.waitFor(() => expect(onMove).toHaveBeenCalledWith("q1", "q3"));
  spy.mockRestore();
});

it("reverts and shows an error when the move fails", async () => {
  const spy = stubRowLayout();
  const onMove = vi.fn().mockRejectedValue(new Error("boom"));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<MessageQueue queue={three} active={false} disabled={false} canSteer onAction={vi.fn()} onMove={onMove}/>);
  screen.getAllByRole("button", { name: "Reorder queued message" })[0].focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowDown}");
  await userEvent.keyboard(" ");
  expect((await screen.findByRole("alert")).textContent).toContain("Could not reorder queued message: boom");
  expect(screen.getAllByRole("listitem").map(li => li.textContent)[0]).toContain("Message q1");
  expect(error.mock.calls.some(call => String(call[0]).includes("message_queue.move_failed"))).toBe(true);
  error.mockRestore(); spy.mockRestore();
});

it("says why a queue is paused in plain words", () => {
  const { rerender } = render(<MessageQueue queue={{ ...queue, paused: true, pause_reason: "user_pause" }} active={false} disabled={false} canSteer={false} onAction={vi.fn()}/>);
  expect(screen.getByRole("status").textContent).toContain("Paused · you paused it");
  rerender(<MessageQueue queue={{ ...queue, paused: true, pause_reason: "turn_failed" }} active={false} disabled={false} canSteer={false} onAction={vi.fn()}/>);
  expect(screen.getByRole("status").textContent).toContain("Paused · last turn failed");
  rerender(<MessageQueue queue={{ ...queue, paused: true, pause_reason: null }} active={false} disabled={false} canSteer={false} onAction={vi.fn()}/>);
  expect(screen.getByRole("status").textContent).toContain("reason not recorded");
});

const withDispatch = (dispatch: object) => ({ ...queue, messages: [{ ...queue.messages[0], dispatch }] });
it("shows a Deciding label while the backend picks, with Steer still available", () => {
  render(<MessageQueue queue={withDispatch({ state: "deciding" }) as never} active disabled={false} canSteer onAction={vi.fn()}/>);
  expect(screen.getByText("Deciding…")).toBeTruthy();
  expect((screen.getByRole("button", { name: "Steer instead" }) as HTMLButtonElement).disabled).toBe(false);
});
it("shows Queued with the muted reason once decided", () => {
  render(<MessageQueue queue={withDispatch({ state: "decided", choice: "queue", reason: "Unrelated to the current task" }) as never} active disabled={false} canSteer onAction={vi.fn()}/>);
  expect(screen.getByText(/^Queued/).textContent).toContain("Unrelated to the current task");
});
it("shows a visible warning with the error in the title when the decision failed", () => {
  render(<MessageQueue queue={withDispatch({ state: "failed", error: "model timed out" }) as never} active disabled={false} canSteer onAction={vi.fn()}/>);
  const warning = screen.getByRole("alert");
  expect(warning.textContent).toContain("Couldn't decide · left queued");
  expect(warning.getAttribute("title")).toBe("model timed out");
});
it("labels the send button Send when no turn is running and never offers Interrupt", () => {
  render(<MessageQueue queue={queue} active={false} disabled={false} canSteer onAction={vi.fn()}/>);
  expect(screen.getByRole("button", { name: "Send now" }).textContent).toBe("Send");
  expect(screen.queryByRole("button", { name: "Interrupt and run this now" })).toBeNull();
});

it("shows a pending state at once on tap and blocks a second tap until the row leaves", async () => {
  let resolve!: () => void;
  const onAction = vi.fn(() => new Promise<void>(r => { resolve = r; }));
  const { rerender } = render(<MessageQueue queue={queue} active disabled={false} canSteer onAction={onAction}/>);
  const button = screen.getByRole("button", { name: "Steer instead" }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  await userEvent.click(button);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.querySelector("svg.message-queue-spinner")).not.toBeNull();
  expect(button.disabled).toBe(true);
  await userEvent.click(button);
  expect(onAction).toHaveBeenCalledTimes(1);
  await act(async () => { resolve(); });
  expect(button.disabled).toBe(true); // resolved but still queued: stays pending
  rerender(<MessageQueue queue={{ ...queue, messages: [] }} active disabled={false} canSteer onAction={onAction}/>);
  expect(onAction).toHaveBeenCalledTimes(1);
});
it("shows a rejected steer as an inline row error and re-enables the button", async () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const onAction = vi.fn().mockRejectedValue(new Error("Mac unreachable"));
  render(<MessageQueue queue={queue} active disabled={false} canSteer onAction={onAction}/>);
  await userEvent.click(screen.getByRole("button", { name: "Steer instead" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Mac unreachable");
  expect((screen.getByRole("button", { name: "Steer instead" }) as HTMLButtonElement).disabled).toBe(false);
  expect(spy.mock.calls.some(c => String(c[0]).includes("message_queue.action_failed"))).toBe(true);
  spy.mockRestore();
});
it("explains why Steer is disabled when the host cannot steer and blocks activation", async () => {
  const onAction = vi.fn();
  render(<MessageQueue queue={queue} active disabled={false} canSteer={false} onAction={onAction}/>);
  const button = screen.getByRole("button", { name: "Steer instead" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(button.title).toContain("not supported");
  await userEvent.click(button);
  expect(onAction).not.toHaveBeenCalled();
});
it("says a message is waiting for usage, with the reason, and lets the user send it anyway", async () => {
  const onAction = vi.fn();
  const error = "Waiting for usage: every allowed agent is below its reserve";
  render(<MessageQueue queue={{ ...queue, paused: true, pause_reason: "usage_wait", error }} active={false} disabled={false} canSteer={false} onAction={onAction}/>);
  expect(screen.getByText("1 queued · Waiting for usage")).toBeTruthy();
  // The state row already says "Waiting for usage": the reason is not prefixed with it again.
  expect(screen.getByText("Every allowed agent is below its reserve").getAttribute("role")).toBe("status");
  const resume = screen.getByRole("button", { name: "Resume" });
  expect(resume.title).toContain("without waiting for usage");
  await userEvent.click(resume);
  expect(onAction.mock.calls[0][0]).toBe("resume");
  // Two lines until tapped: a long reason must not push the queued message and the composer out of view.
  const reason = screen.getByText("Every allowed agent is below its reserve");
  expect(reason.title).toBe(error);
  expect(reason.hasAttribute("data-open")).toBe(false);
  await userEvent.click(reason);
  expect(reason.hasAttribute("data-open")).toBe(true);
});
