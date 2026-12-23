import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
import { createShowAndTell } from "./showAndTell";
import { DONE_DISMISS_MS } from "./ProgressCard";
import { TitlebarProcessing } from "./TitlebarProcessing";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const newStore = () => createShowAndTell(vi.fn().mockResolvedValue([]) as never, vi.fn().mockResolvedValue(() => {}) as never);
const session = { id: "s2", title: "Fix composer overflow", project: "p1", status: "running", error: null, pending: null };
const db = { accounts: [], projects: [{ id: "p1", name: "Freddai" }], sessions: [session] } as never;
const ui = (store: ReturnType<typeof newStore>, onOpenThread = vi.fn()) => <TitlebarProcessing enabled db={db} onOpenThread={onOpenThread} store={store} />;

it("renders nothing without jobs or when disabled", () => {
  const store = newStore();
  const { container, rerender } = render(ui(store));
  expect(container.firstChild).toBeNull();
  act(() => { store.applyState({ id: "j1", phase: "analyzing" }); });
  rerender(<TitlebarProcessing enabled={false} db={db} onOpenThread={() => {}} store={store} />);
  expect(container.firstChild).toBeNull();
});

it("shows the current stage as a polite status chip and does not open the checklist by itself", () => {
  const store = newStore();
  render(ui(store));
  act(() => { store.applyState({ id: "j1", phase: "transcribing" }); });
  const chip = screen.getByRole("status");
  expect(chip.getAttribute("aria-live")).toBe("polite");
  expect(chip.textContent).toContain("Processing · Transcribing");
  expect(screen.getByRole("button", { name: "Processing · Transcribing" }).getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText("Processing show and tell")).toBeNull();
  act(() => { store.applyState({ id: "j1", phase: "framing" }); });
  expect(chip.textContent).toContain("Processing · Grabbing frames");
  // Stage changes never open the popover either.
  expect(screen.queryByText("Processing show and tell")).toBeNull();
});

it("clicking the chip opens the checklist, one card per job", async () => {
  const store = newStore();
  render(ui(store));
  act(() => { store.applyState({ id: "j1", phase: "analyzing" }); store.applyState({ id: "j2", phase: "transcribing" }); });
  const trigger = screen.getByRole("button", { name: "Processing 2 show and tells" });
  await act(async () => { trigger.click(); });
  expect(await screen.findAllByText("Processing show and tell")).toHaveLength(2);
  expect(screen.getAllByRole("listitem").length).toBe(8);
});

it("done shows a check, Open thread, opens the thread and clears the job", async () => {
  const store = newStore(); const onOpen = vi.fn();
  render(ui(store, onOpen));
  act(() => { store.applyState({ id: "j1", phase: "done", session_id: "s2" }); });
  expect(screen.getByRole("status").textContent).toContain("Show and tell processed");
  await act(async () => { screen.getByRole("button", { name: "Open thread" }).click(); });
  expect(onOpen).toHaveBeenCalledWith("s2");
  expect(store.getSnapshot().jobs).toEqual([]);
  expect(screen.queryByRole("status")).toBeNull();
});

it("done clears itself after the same delay the toast had, even with the popover closed", () => {
  vi.useFakeTimers();
  const store = newStore();
  render(ui(store));
  act(() => { store.applyState({ id: "j1", phase: "done", session_ids: ["a", "b"] } as never); });
  expect(screen.queryByRole("button", { name: "Open thread" })).toBeNull();
  act(() => { vi.advanceTimersByTime(DONE_DISMISS_MS - 100); });
  expect(store.getSnapshot().jobs).toHaveLength(1);
  act(() => { vi.advanceTimersByTime(200); });
  expect(store.getSnapshot().jobs).toHaveLength(0);
});

it("error is a destructive chip that persists until dismissed, with the error and actions in the popover", async () => {
  vi.useFakeTimers();
  const store = newStore();
  render(ui(store));
  act(() => { store.applyState({ id: "j1", phase: "error", error: "Analysis failed: empty response" }); });
  const chip = screen.getByRole("status");
  expect(chip.getAttribute("data-state")).toBe("error");
  expect(chip.textContent).toContain("Show and tell failed");
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(screen.getByRole("status").textContent).toContain("Show and tell failed");
  expect(screen.queryByText("Analysis failed: empty response")).toBeNull();
  await act(async () => { screen.getByRole("button", { name: "Show and tell failed" }).click(); });
  expect(screen.getByText("Analysis failed: empty response")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
  await act(async () => { screen.getByRole("button", { name: "Recover saved recording" }).click(); });
  expect(store.getSnapshot().jobs).toEqual([]);
  expect(screen.queryByRole("status")).toBeNull();
});
