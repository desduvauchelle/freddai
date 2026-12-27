import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardTab, detailRepeatsTitle, type BoardActions } from "./BoardTab";
import type { ChiefBoard } from "./buildManagerBoard";
import type { ManagerItem } from "./types";

afterEach(cleanup);
const item = (id: string, section: ManagerItem["section"], over: Partial<ManagerItem> = {}): ManagerItem => ({ id, title: `Title ${id}`, section, kind: "task", updated: "3d ago", ...over });
const board = (over: Partial<ChiefBoard> = {}): ChiefBoard => ({ in_progress: [], next: [], done: [], recurring: [], ...over });
const actions = (over: Partial<BoardActions> = {}): BoardActions => ({ done: vi.fn(async () => {}), drop: vi.fn(async () => {}), add: vi.fn(async () => {}), ...over });

describe("detailRepeatsTitle", () => {
  it("matches case-insensitively, ignoring trailing ellipses, in either direction", () => {
    expect(detailRepeatsTitle("Fix the login bug", "fix the login bug  ")).toBe(true);
    expect(detailRepeatsTitle("Fix the login bug in the redirect", "Fix the login…")).toBe(true);
    expect(detailRepeatsTitle("Fix", "Fix the login bug...")).toBe(true);
    expect(detailRepeatsTitle("Fix the login bug", "Waiting for your approval")).toBe(false);
    expect(detailRepeatsTitle("Fix", undefined)).toBe(true);
  });
});

describe("BoardTab rows", () => {
  it("keeps the description out of the row until Details is pressed, and never offers one that repeats the title", () => {
    render(<BoardTab board={board({ next: [item("todo:a", "next", { title: "Call the bank", detail: "call the bank…" }), item("todo:b", "next", { detail: "Needs the invoice" })] })} />);
    expect(screen.queryByText("call the bank…")).toBeNull();
    expect(screen.queryByText("Needs the invoice")).toBeNull();
    expect(screen.getAllByText("3d ago")).toHaveLength(2);
    const toggles = screen.getAllByRole("button", { name: "Details" });
    expect(toggles).toHaveLength(1);
    expect(toggles[0].getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggles[0]);
    const shown = screen.getByText("Needs the invoice");
    expect(shown.id).toBe(screen.getByRole("button", { name: "Hide details" }).getAttribute("aria-controls"));
    fireEvent.click(screen.getByRole("button", { name: "Hide details" }));
    expect(screen.queryByText("Needs the invoice")).toBeNull();
  });

  it("draws every row with the shared thread card: full-width title, then status, project and time on one meta row", () => {
    const prompt = "Investigate and fix the thing. ".repeat(40);
    const { container } = render(<BoardTab board={board({ in_progress: [item("todo:long", "in_progress", { title: "Keep the selected permission mode across sessions", detail: prompt, live: true, project: { id: "p", name: "freddai", color: "#e8833a" }, updated: "4m ago" })] })} actions={actions()} />);
    const card = container.querySelector("li > .thread-card-wrap[data-stacked]") as HTMLElement;
    expect(card).not.toBeNull();
    expect(container.querySelector(".chief-row")).toBeNull();
    const text = card.querySelector(".thread-card > .thread-card-text") as HTMLElement;
    // The title is the text column's first child and nothing sits beside it: the status chip lives in the meta row, not next to the title.
    expect(text.firstElementChild?.tagName).toBe("STRONG");
    expect(card.querySelector(".thread-card")!.children).toHaveLength(1);
    const meta = text.querySelector(".thread-card-meta-row") as HTMLElement;
    expect([...meta.children].map(e => e.textContent)).toEqual(["Running", "freddai", "4m ago"]);
    expect(meta.querySelector(".project-pill")).not.toBeNull();
    expect(container.textContent).not.toContain("Investigate and fix");
    // Actions and the details toggle are siblings of the card body, never nested in a button.
    expect(card.querySelector("button button")).toBeNull();
    expect(within(card.querySelector(".thread-card-foot") as HTMLElement).getAllByRole("button").map(b => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Details", "Mark done", "Dismiss"]);
  });

  it("names each state on the status chip", () => {
    const { container } = render(<BoardTab board={board({
      in_progress: [item("thread:a", "in_progress", { live: true, detail: "Starting", statusLabel: "Starting" }), item("thread:w", "in_progress", { detail: "Waiting", statusLabel: "Waiting" }), item("todo:c", "in_progress", { detail: "Master Chief is checking the result", statusLabel: "Checking result" }), item("todo:i", "in_progress")],
      next: [item("todo:n", "next")], done: [item("todo:d", "done")],
      recurring: [{ id: "r1", title: "Weekly check", cadence: "Every Monday 9:00", next: "in 2 days", status: "ok", lastResult: "Last run: ok" }, { id: "r2", title: "Paused one", cadence: "Daily", next: "not scheduled", status: "paused" }, { id: "r3", title: "Broken one", cadence: "Daily", next: "in 1h", status: "attention", lastResult: "Last run: failed, timeout" }],
    })} />);
    const chips = [...container.querySelectorAll(".thread-card-status")].map(e => `${e.textContent}:${e.getAttribute("data-status")}`);
    expect(chips).toEqual(["Starting:running", "Waiting:unknown", "Checking result:unknown", "In progress:unknown", "To do:unknown", "Done:done", "Scheduled:unknown", "Paused:unknown", "Check:failed"]);
    // A state that is already the chip is not offered again as details; the checking sentence and a schedule's last result are.
    expect(screen.getAllByRole("button", { name: "Details" })).toHaveLength(3);
    expect(screen.getByText("Every Monday 9:00 · next in 2 days")).toBeTruthy();
    expect(screen.getByText("Daily", { selector: ".thread-card-time" })).toBeTruthy();
  });

  it("shows a muted 'Checked by Master Chief' chip only when the item is flagged", () => {
    render(<BoardTab board={board({ done: [item("todo:a", "done", { detail: "Shipped", checkedByChief: true }), item("todo:b", "done", { detail: "Confirmed" })] })} />);
    const chips = screen.getAllByText("Checked by Master Chief");
    expect(chips).toHaveLength(1);
    expect(chips[0].className).toContain("commander-chip");
    expect(chips[0].hasAttribute("data-muted")).toBe(true);
    fireEvent.click(screen.getAllByRole("button", { name: "Details" })[0]);
    expect(screen.getByText("Shipped")).toBeTruthy();
  });

  it("only a live in-progress row spins", () => {
    const { container } = render(<BoardTab board={board({ in_progress: [item("thread:a", "in_progress", { live: true }), item("thread:b", "in_progress", { live: false })] })} />);
    const rows = container.querySelectorAll("li");
    expect(rows[0].querySelector(".thread-card-spinner")).not.toBeNull();
    expect(rows[1].querySelector(".thread-card-spinner")).toBeNull();
  });

  it("the check marks a to-do done and refreshes through the action", async () => {
    const a = actions();
    render(<BoardTab board={board({ in_progress: [item("todo:t1", "in_progress")] })} actions={a} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    await waitFor(() => expect(a.done).toHaveBeenCalledWith("t1"));
  });

  it("the x dismisses a to-do and does not open its thread", async () => {
    const a = actions(), open = vi.fn();
    render(<BoardTab board={board({ next: [item("todo:t2", "next", { threadId: "th" })] })} actions={a} onOpenThread={open} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(a.drop).toHaveBeenCalledWith("t2"));
    expect(open).not.toHaveBeenCalled();
  });

  it("a card that opens a thread still tells a screen reader its status, project and time", () => {
    render(<BoardTab board={board({ in_progress: [item("thread:x", "in_progress", { threadId: "x", live: true, project: { id: "p", name: "freddai" }, updated: "4m ago" })] })} onOpenThread={vi.fn()} />);
    const open = screen.getByRole("button", { name: "Open thread: Title thread:x" });
    expect(document.getElementById(open.getAttribute("aria-describedby")!)?.textContent).toBe("Runningfreddai4m ago");
  });

  it("thread-only rows have no done or dismiss button but still open", () => {
    const open = vi.fn();
    render(<BoardTab board={board({ in_progress: [item("thread:x", "in_progress", { threadId: "x" })] })} actions={actions()} onOpenThread={open} />);
    expect(screen.queryByRole("button", { name: "Mark done" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Open thread/ }));
    expect(open).toHaveBeenCalledWith("x");
  });

  it("shows a failed save visibly", async () => {
    const a = actions({ done: vi.fn(async () => { throw new Error("boom"); }) });
    render(<BoardTab board={board({ next: [item("todo:t3", "next")] })} actions={a} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    expect((await screen.findByRole("alert")).textContent).toContain("boom");
  });
});

describe("BoardTab add to-do", () => {
  it("renders the input in an empty Next section and adds on Enter", async () => {
    const a = actions();
    render(<BoardTab board={board()} actions={a} />);
    const input = screen.getByRole("textbox", { name: "New to-do" });
    fireEvent.change(input, { target: { value: "  Buy milk " } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(a.add).toHaveBeenCalledWith("Buy milk", undefined));
    await waitFor(() => expect((input as HTMLInputElement).value).toBe(""));
  });

  it("offers a project select for Master Chief and passes the choice", async () => {
    const a = actions({ projects: [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }], defaultProject: "p2" });
    render(<BoardTab board={board()} actions={a} />);
    fireEvent.change(screen.getByRole("textbox", { name: "New to-do" }), { target: { value: "x" } });
    fireEvent.submit(screen.getByRole("textbox", { name: "New to-do" }).closest("form")!);
    await waitFor(() => expect(a.add).toHaveBeenCalledWith("x", "p2"));
  });

  it("has no add input without actions (mobile)", () => {
    render(<BoardTab board={board({ next: [item("todo:q", "next")] })} />);
    expect(screen.queryByRole("textbox", { name: "New to-do" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark done" })).toBeNull();
  });
});
