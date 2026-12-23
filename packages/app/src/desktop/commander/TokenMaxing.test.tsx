import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { TokenMaxingSettings } from "./api";
import { span, TokenMaxing } from "./TokenMaxing";
import { SAMPLE_NOW, sampleTokenMaxing } from "./TokenMaxing.sample";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const api = (settings: Partial<TokenMaxingSettings> = {}) => {
  let current = sampleTokenMaxing(settings);
  return {
    getTokenMaxing: vi.fn(async () => current),
    saveTokenMaxing: vi.fn(async (s: TokenMaxingSettings) => (current = sampleTokenMaxing(s))),
  };
};
const checked = (label: string | RegExp) => (screen.getByLabelText(label) as HTMLInputElement).checked;
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

it("is off by default and still shows what would be next, on which account, and when it resets", async () => {
  render(<TokenMaxing api={api()} />);
  const now = within(await screen.findByRole("status"));
  expect(checked("Enable Token Maxing")).toBe(false);
  expect(checked(/^Dry run/)).toBe(true);
  expect(value("Hours before the reset")).toBe("10");
  expect(value("Reserve percent")).toBe("5");
  expect(now.getByText("Would be next")).toBeTruthy();
  expect(now.getByText("Port the save system")).toBeTruthy();
  expect(now.getByText("RS Luc: 24% left, 19 points usable")).toBeTruthy();
  expect(now.getByText(/^in 1h \(/)).toBeTruthy();
  expect(now.getByText("Token Maxing is off.")).toBeTruthy();
  // Off: there is nothing to pause.
  expect(screen.queryByRole("button", { name: /Pause Token Maxing/ })).toBeNull();
});

it("shows why each selected account and marked to-do is skipped", async () => {
  render(<TokenMaxing api={api()} />);
  await screen.findByText("Skipped. Resets in 2 days; Token Maxing starts 10h before the reset.");
  expect(screen.getByText("Ready. 24% left, resets in 1h; 19 points can be used.")).toBeTruthy();
  expect(screen.getByText("Skipped. Autonomy policy: this project is not among the projects that may start tasks on their own.")).toBeTruthy();
  // An account that is not selected has no verdict; an unmarked to-do has none either.
  expect(checked("Codex RS")).toBe(false);
  expect(checked("Rename the scene folders")).toBe(false);
});

it("marks, reorders within a project and saves everything in one go", async () => {
  const a = api();
  render(<TokenMaxing api={a} />);
  await screen.findByRole("status");
  expect(screen.getByRole("button", { name: "Save Token Maxing" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByLabelText("Rename the scene folders"));
  // Marked last, so it is third in its project; move it to the top.
  fireEvent.click(screen.getByRole("button", { name: "Move Rename the scene folders up" }));
  fireEvent.click(screen.getByRole("button", { name: "Move Rename the scene folders up" }));
  expect(screen.getByRole("button", { name: "Move Rename the scene folders up" })).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByLabelText("Enable Token Maxing"));
  fireEvent.click(screen.getByLabelText("LC"));
  fireEvent.change(screen.getByLabelText("Hours before the reset"), { target: { value: "6" } });
  fireEvent.change(screen.getByLabelText("Reserve percent"), { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "Save Token Maxing" }));
  await screen.findByText("Saved");
  // The other project's to-do keeps its place; the reserve cannot go below 5.
  expect(a.saveTokenMaxing).toHaveBeenCalledWith({ enabled: true, paused: false, dryRun: true, accounts: ["luc"], hoursBeforeReset: 6, reservePercent: 5, maxTaskMinutes: 45, maxTaskPoints: 10, maxTasksPerWindow: 4, marks: ["t4", "t1", "t2", "t3"] });
});

it("pauses and resumes at once without losing unsaved edits", async () => {
  const a = api({ enabled: true, dryRun: false });
  render(<TokenMaxing api={a} />);
  const now = within(await screen.findByRole("status"));
  expect(now.getByText("Next")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Pause Token Maxing" }));
  await screen.findByRole("button", { name: "Resume Token Maxing" });
  expect(a.saveTokenMaxing).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true, paused: true, dryRun: false }));
  expect(screen.getByText("Paused.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Resume Token Maxing" }));
  await screen.findByRole("button", { name: "Pause Token Maxing" });
  expect(a.saveTokenMaxing).toHaveBeenLastCalledWith(expect.objectContaining({ paused: false }));
});

it("shows the running task and a dry run for what it is", async () => {
  const running = { todo: "t1", title: "Port the save system", project: "sky", account: "luc", thread: "th", startedAt: SAMPLE_NOW - 720, resetAt: SAMPLE_NOW + 3_600, remainingAtStart: 24 };
  const status = sampleTokenMaxing({ enabled: true, dryRun: false });
  render(<TokenMaxing api={{ getTokenMaxing: async () => ({ ...status, running, plan: { ...status.plan, next: null, idle: "One task at a time: \"Port the save system\" is running." } }), saveTokenMaxing: vi.fn() }} />);
  await screen.findByText(/^Port the save system on RS Luc, for 12m\. Stops at the reset \(.*\) or at 5% left\.$/);
  cleanup();
  render(<TokenMaxing api={api({ enabled: true, dryRun: true })} />);
  await screen.findByText("Dry run: nothing is started.");
});

it("refreshes the status in the background without overwriting edits, and reports failures", async () => {
  vi.useFakeTimers();
  const a = api();
  render(<TokenMaxing api={a} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  fireEvent.click(screen.getByLabelText("Enable Token Maxing"));
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(a.getTokenMaxing).toHaveBeenCalledTimes(2);
  expect(checked("Enable Token Maxing")).toBe(true);
  a.saveTokenMaxing.mockRejectedValueOnce(new Error("reservePercent must be between 5 and 90, got 2"));
  fireEvent.click(screen.getByRole("button", { name: "Save Token Maxing" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(screen.getByRole("alert").textContent).toBe("Couldn't save: reservePercent must be between 5 and 90, got 2");
  vi.useRealTimers();
  cleanup();
  render(<TokenMaxing api={{ getTokenMaxing: async () => { throw new Error("Master Chief is not set up yet"); }, saveTokenMaxing: vi.fn() }} />);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't load Token Maxing: Master Chief is not set up yet"));
});

it("does not render from a response that is not a status", async () => {
  render(<TokenMaxing api={{ getTokenMaxing: (async () => ({})) as never, saveTokenMaxing: vi.fn() }} />);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't load Token Maxing: this Mac's Freddai does not support it yet."));
  expect(screen.queryByRole("status")).toBeNull();
  expect(checked("Enable Token Maxing")).toBe(false);
});

it("formats durations", () => {
  expect([30, 60, 3_600, 5_400, 172_800, 180_000].map(span)).toEqual(["under 1m", "1m", "1h", "1h 30m", "2d", "2d 2h"]);
});
