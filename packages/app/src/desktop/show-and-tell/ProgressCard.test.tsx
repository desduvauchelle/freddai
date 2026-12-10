import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
import { createShowAndTell, type ShowAndTell } from "./showAndTell";
import { ProgressCard } from "./ProgressCard";
import { ThreadLinksContext } from "../../conversation/ThreadLinksContext";

const links = (onOpen: (id: string) => void) => ({ openThread: onOpen, threadInfo: (id: string) => ({ title: `Title of ${id}`, projectName: "Freddai", status: "running" as const }) });

afterEach(() => { cleanup(); vi.useRealTimers(); });
const walk = (over: Partial<ShowAndTell>): ShowAndTell => ({ id: "w1", phase: "transcribing", elapsed: 5, startedAt: null, level: 0, ...over });
const opts = { project: "p", account: "a", permission_mode: "ask" as const, reply_to_thread: "t1" };

it("marks finished, active and pending steps", () => {
  render(<ProgressCard walk={walk({ phase: "framing" })} />);
  const steps = screen.getAllByRole("listitem");
  expect(steps.map(s => s.getAttribute("data-step"))).toEqual(["done", "done", "active", "todo"]);
  expect(screen.getByText("Grabbing frames")).toBeTruthy();
});
it("shows a thread card when done, opens the thread from it, and auto-dismisses after 10 seconds", async () => {
  vi.useFakeTimers();
  const store = createShowAndTell(vi.fn() as never, vi.fn() as never);
  store.seed({ id: "w1", startedAt: 0 });
  store.applyState({ id: "w1", phase: "done", session_id: "s9" });
  const onOpen = vi.fn();
  render(<ThreadLinksContext.Provider value={links(onOpen)}><ProgressCard walk={store.getSnapshot().jobs[0]} store={store} /></ThreadLinksContext.Provider>);
  expect(screen.getByText("Show and tell processed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Open thread" })).toBeNull();
  expect(screen.getByText("Title of s9")).toBeTruthy();
  act(() => { screen.getByRole("button", { name: "Open thread: Title of s9" }).click(); });
  expect(onOpen).toHaveBeenCalledWith("s9");
  cleanup(); store.dismiss("w1");
  store.seed({ id: "w2", startedAt: 0 });
  store.applyState({ id: "w2", phase: "done", session_id: "s10" });
  render(<ProgressCard walk={store.getSnapshot().jobs[0]} store={store} />);
  act(() => { vi.advanceTimersByTime(9_900); });
  expect(store.getSnapshot().jobs).toHaveLength(1);
  act(() => { vi.advanceTimersByTime(200); });
  expect(store.getSnapshot().jobs).toEqual([]);
});
it("shows Starting thread n/m while launching several threads", () => {
  render(<ProgressCard walk={walk({ phase: "launching", launched: 2, total: 5 })} />);
  expect(screen.getByText("Starting thread 3/5")).toBeTruthy();
  cleanup();
  render(<ProgressCard walk={walk({ phase: "launching", launched: 0, total: 1 })} />);
  expect(screen.getByText("Starting thread")).toBeTruthy();
});
it("shows a card per thread (capped) and a count of the rest when several threads were started", () => {
  const store = createShowAndTell(vi.fn() as never, vi.fn() as never);
  store.seed({ id: "w1", startedAt: 0 });
  store.applyState({ id: "w1", phase: "done", session_id: "s1", session_ids: ["s1", "s2", "s3", "s4", "s5"] });
  const onOpen = vi.fn();
  render(<ThreadLinksContext.Provider value={links(onOpen)}><ProgressCard walk={store.getSnapshot().jobs[0]} store={store} /></ThreadLinksContext.Provider>);
  expect(screen.getAllByRole("button", { name: /^Open thread:/ })).toHaveLength(3);
  expect(screen.getByText("+2 more threads started")).toBeTruthy();
  act(() => { screen.getByRole("button", { name: "Open thread: Title of s2" }).click(); });
  expect(onOpen).toHaveBeenCalledWith("s2");
});
it("on error shows the transcript and sends it as is with the same options", async () => {
  const call = vi.fn().mockResolvedValue(undefined);
  const store = createShowAndTell(call as never, vi.fn() as never);
  store.seed({ id: "w1", startedAt: 0 });
  await store.send(opts);
  store.applyState({ id: "w1", phase: "error", error: "Analysis returned non-JSON", transcript: "the save button is dead" });
  render(<ProgressCard walk={store.getSnapshot().jobs[0]} store={store} />);
  expect(screen.getByRole("alert").textContent).toContain("Analysis returned non-JSON");
  expect(screen.getByText("the save button is dead")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Send transcript as is" }));
  expect(call).toHaveBeenLastCalledWith("show_and_tell_send_transcript", { id: "w1", opts: { ...opts, split: "single" } });
});
it("Discard cancels the recording", async () => {
  const call = vi.fn().mockResolvedValue(undefined);
  const store = createShowAndTell(call as never, vi.fn() as never);
  store.seed({ id: "w1", startedAt: 0 });
  store.applyState({ id: "w1", phase: "error", error: "boom" });
  render(<ProgressCard walk={store.getSnapshot().jobs[0]} store={store} />);
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(call).toHaveBeenCalledWith("show_and_tell_cancel", { id: "w1" });
  expect(store.getSnapshot().jobs).toEqual([]);
});

it("lets a failed recording recover saved audio without discarding it", async () => {
  const call = vi.fn().mockResolvedValue([{ id: 'w1', started_at: 1, duration_s: 180 }]);
  const store = createShowAndTell(call as never, vi.fn() as never);
  store.seed({ id: 'w1', startedAt: 0 });
  store.applyState({ id: 'w1', phase: 'error', error: 'The audio was saved' });
  render(<ProgressCard walk={store.getSnapshot().jobs[0]} store={store} />);
  await userEvent.click(screen.getByRole('button', { name: 'Recover saved recording' }));
  expect(call).toHaveBeenCalledWith('show_and_tell_orphans');
  expect(call).not.toHaveBeenCalledWith('show_and_tell_cancel', expect.anything());
  expect(store.getSnapshot().orphans[0].id).toBe('w1');
});
