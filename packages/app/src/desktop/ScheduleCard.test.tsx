import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ScheduleCard, scheduleHealth } from "./ScheduleCard";
import type { Schedule } from "./types";

afterEach(cleanup);
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
HTMLElement.prototype.hasPointerCapture = () => false;
HTMLElement.prototype.releasePointerCapture = vi.fn();
HTMLElement.prototype.setPointerCapture = vi.fn();
HTMLElement.prototype.scrollIntoView = vi.fn();

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const base: Schedule = { id: "s", name: "Morning digest", project: "p", account: "a", routing: "fixed", cron: "0 5 * * *", timezone: "UTC", prompt: "x", enabled: true, options: {}, next_due: NOW + 20 * 3600_000, runs: [{ id: "r", due: NOW - 2 * 3600_000, state: "done", session: "t", reason: null }] };
const handlers = () => ({ onToggle: vi.fn(), onRun: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn() });

it("shows cadence, next run, project, last result and run count", () => {
  render(<ScheduleCard schedule={base} projectName="Canvas" now={NOW} {...handlers()} />);
  expect(screen.getByText("Daily at 5:00 AM")).toBeTruthy();
  expect(screen.getByText(/^Next in 20 hours/)).toBeTruthy();
  expect(screen.getByText("Canvas")).toBeTruthy();
  expect(screen.getByText(/^Done 2 hours ago/)).toBeTruthy();
  expect(screen.getByText("1 run")).toBeTruthy();
});

it("hides the project chip when scoped and shows Paused when disabled", () => {
  render(<ScheduleCard schedule={{ ...base, enabled: false }} projectName="Canvas" hideProject now={NOW} {...handlers()} />);
  expect(screen.queryByText("Canvas")).toBeNull();
  expect(screen.getByText("Paused")).toBeTruthy();
});

it("the switch pauses an active schedule and resumes a paused one", async () => {
  const h = handlers();
  const { rerender } = render(<ScheduleCard schedule={base} now={NOW} {...h} />);
  await userEvent.click(screen.getByRole("switch", { name: "Pause Morning digest" }));
  expect(h.onToggle).toHaveBeenLastCalledWith(false);
  rerender(<ScheduleCard schedule={{ ...base, enabled: false }} now={NOW} {...h} />);
  await userEvent.click(screen.getByRole("switch", { name: "Resume Morning digest" }));
  expect(h.onToggle).toHaveBeenLastCalledWith(true);
});

it("Run now calls onRun; the overflow menu offers Edit and Delete…", async () => {
  const h = handlers();
  render(<ScheduleCard schedule={base} now={NOW} {...h} />);
  await userEvent.click(screen.getByRole("button", { name: "Run now" }));
  expect(h.onRun).toHaveBeenCalledOnce();
  await userEvent.click(screen.getByRole("button", { name: "More actions for Morning digest" }));
  expect(screen.getByRole("menuitem", { name: "Edit" })).toBeTruthy();
  await userEvent.click(screen.getByRole("menuitem", { name: "Delete…" }));
  expect(h.onDelete).toHaveBeenCalledOnce();
});

it("a failed last run turns the health to failed", () => {
  expect(scheduleHealth({ ...base, runs: [{ ...base.runs[0], state: "failed" }] })).toBe("failed");
  expect(scheduleHealth({ ...base, enabled: false })).toBe("paused");
});

it("is one row: Run now is an icon button, history is closed until the chevron is used", async () => {
  render(<ScheduleCard schedule={base} projectName="Canvas" projectColor="rgb(1, 2, 3)" projectUppercase={false} now={NOW} {...handlers()} />);
  expect(screen.queryByText("Open thread")).toBeNull();
  const chevron = screen.getByRole("button", { name: "Run history (1)" });
  expect(chevron.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(chevron);
  expect(chevron.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getAllByText(/ · done/).length).toBeGreaterThan(0);
});

it("shows the project name in the project colour and the uppercase setting", () => {
  render(<ScheduleCard schedule={base} projectName="Canvas" projectColor="rgb(1, 2, 3)" projectUppercase now={NOW} {...handlers()} />);
  const name = screen.getByText("CANVAS");
  expect(name.closest(".project-pill")).toBeTruthy();
  expect((name.parentElement!.querySelector(".project-pill-dot") as HTMLElement).style.background).toBe("rgb(1, 2, 3)");
});
