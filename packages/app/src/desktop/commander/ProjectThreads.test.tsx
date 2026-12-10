import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ProjectThreads, projectThreadList } from "./ProjectThreads";

afterEach(cleanup);
const t = (id: string, project: string, updated: number, extra: Record<string, unknown> = {}) => ({ id, title: `Thread ${id}`, project, status: "done", updated, ...extra });

it("lists every non-archived thread of the managed project, merged with delegated ones, newest first", () => {
  const all = [t("a", "p", 1), t("b", "p", 5), t("c", "other", 9), t("d", "p", 3, { archived: true }), t("e", "p", 4, { deleted_at: 1 })];
  const delegated = [t("b", "p", 5), t("x", "other", 7)];
  expect(projectThreadList(all, delegated, "p").map(x => x.id)).toEqual(["x", "b", "a"]);
});

it("caps the initial render and offers Show all N", async () => {
  const threads = Array.from({ length: 35 }, (_, i) => t(`t${i}`, "p", 100 - i));
  render(<ProjectThreads threads={threads} projectName="Canvas" onOpenThread={vi.fn()} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(30);
  await userEvent.click(screen.getByRole("button", { name: "Show all 35" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(35);
});

it("opens a thread and shows its status; empty copy names the project", async () => {
  const open = vi.fn();
  const { rerender } = render(<ProjectThreads threads={[t("a", "p", 1, { status: "running" })]} projectName="Canvas" onOpenThread={open} />);
  expect(screen.getByText("Running")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Thread a" }));
  expect(open).toHaveBeenCalledWith("a");
  rerender(<ProjectThreads threads={[]} projectName="Canvas" onOpenThread={open} />);
  expect(screen.getByText("No threads in this project yet.")).toBeTruthy();
});
