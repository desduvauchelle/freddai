import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  it("hides a detail that repeats the title and shows a distinct one with the age", () => {
    render(<BoardTab board={board({ next: [item("todo:a", "next", { title: "Call the bank", detail: "call the bank…" }), item("todo:b", "next", { detail: "Needs the invoice" })] })} />);
    expect(screen.queryByText("call the bank…")).toBeNull();
    expect(screen.getByText("Needs the invoice")).toBeTruthy();
    expect(screen.getAllByText("3d ago")).toHaveLength(2);
  });

  it("shows a muted 'Checked by Master Chief' chip only when the item is flagged", () => {
    render(<BoardTab board={board({ done: [item("todo:a", "done", { detail: "Shipped", checkedByChief: true }), item("todo:b", "done", { detail: "Confirmed" })] })} />);
    const chips = screen.getAllByText("Checked by Master Chief");
    expect(chips).toHaveLength(1);
    expect(chips[0].className).toContain("commander-chip");
    expect(chips[0].hasAttribute("data-muted")).toBe(true);
    expect(screen.getByText("Shipped")).toBeTruthy();
  });

  it("only a live in-progress row spins", () => {
    const { container } = render(<BoardTab board={board({ in_progress: [item("thread:a", "in_progress", { live: true }), item("thread:b", "in_progress", { live: false })] })} />);
    const rows = container.querySelectorAll("li");
    expect(rows[0].querySelector(".animate-spin")).not.toBeNull();
    expect(rows[1].querySelector(".animate-spin")).toBeNull();
  });

  it("the circle marks a to-do done and refreshes through the action", async () => {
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
