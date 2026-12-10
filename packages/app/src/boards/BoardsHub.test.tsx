import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BoardsHub, filterBoards, groupBoards } from "./BoardsHub";
import { makeBoard } from "./boards-test-utils";

afterEach(cleanup);
const boards = [
  makeBoard({ id: "g", title: "Overview" }),
  makeBoard({ id: "w1", title: "Pipeline", scope: { kind: "workspace", id: "ws1" }, scopeLabel: "Work" }),
  makeBoard({ id: "p1", title: "Status", scope: { kind: "project", id: "pr1" }, scopeLabel: "Freddai", status: "failed", statusDetail: { reason: "x" } }),
  makeBoard({ id: "p2", title: "Roadmap", scope: { kind: "project", id: "pr1" }, scopeLabel: "Freddai", updatedAt: 5 }),
  makeBoard({ id: "w2", title: "Home budget", scope: { kind: "workspace", id: "ws2" }, scopeLabel: "Home", status: "refreshing" }),
  makeBoard({ id: "a", title: "Old thing", archived: true }),
];
const setup = (over: Partial<Parameters<typeof BoardsHub>[0]> = {}) => {
  const onOpen = vi.fn(), onRetry = vi.fn();
  render(<BoardsHub boards={boards} error={null} loaded onRetry={onRetry} onOpen={onOpen} {...over} />);
  return { onOpen, onRetry };
};

describe("grouping", () => {
  it("orders Global, then workspaces, then projects, newest board first", () => {
    expect(groupBoards(boards.filter(p => !p.archived)).map(g => [g.title, g.boards.map(p => p.id)])).toEqual([
      ["Global", ["g"]], ["Home", ["w2"]], ["Work", ["w1"]], ["Freddai", ["p1", "p2"]],
    ]);
  });
  it("filters to one project or workspace", () => {
    expect(filterBoards(boards, { kind: "project", id: "pr1" }).map(p => p.id)).toEqual(["p1", "p2"]);
    expect(filterBoards(boards, { kind: "workspace", id: "ws1" }).map(p => p.id)).toEqual(["w1"]);
    expect(filterBoards(boards, null)).toHaveLength(boards.length);
  });
});

describe("BoardsHub", () => {
  it("renders groups with titles, status marks and opens a board", async () => {
    const { onOpen } = setup();
    expect(screen.getByRole("region", { name: "Global" })).toBeTruthy();
    const project = screen.getByRole("region", { name: "Freddai" });
    expect(within(project).getByText("Refresh failed")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Home" })).getByText("Refreshing…")).toBeTruthy();
    expect(screen.queryByText("Old thing")).toBeNull();
    await userEvent.click(within(project).getByRole("button", { name: /Roadmap/ }));
    expect(onOpen).toHaveBeenCalledWith("p2");
  });
  it("marks boards whose refresh will ask for approval", () => {
    const base = makeBoard();
    render(<BoardsHub boards={[makeBoard({ id: "b1", title: "Blocked board", refresh: { ...base.refresh!, unattendedBlocked: "no full access" } })]} error={null} loaded onRetry={vi.fn()} onOpen={vi.fn()} />);
    expect(screen.getByText("Will ask for approval")).toBeTruthy();
  });
  it("shows only the filtered project's boards", () => {
    setup({ filter: { kind: "project", id: "pr1" } });
    expect(screen.queryByRole("region", { name: "Global" })).toBeNull();
    expect(screen.getByText("Status")).toBeTruthy();
  });
  it("reveals archived boards with the toggle", async () => {
    setup();
    await userEvent.click(screen.getByRole("checkbox", { name: /Archived \(1\)/ }));
    expect(screen.getByText("Old thing")).toBeTruthy();
  });
  it("explains that agents create boards when empty", () => {
    setup({ boards: [] });
    expect(screen.getByText("Ask an agent to build a board — it will appear here.")).toBeTruthy();
  });
  it("shows a list-load error with Retry instead of swallowing it", async () => {
    const { onRetry } = setup({ boards: [], error: "Mac is asleep" });
    expect(screen.getByRole("alert").textContent).toContain("Could not load boards: Mac is asleep");
    expect(screen.queryByText(/Ask an agent/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalled();
  });
});
