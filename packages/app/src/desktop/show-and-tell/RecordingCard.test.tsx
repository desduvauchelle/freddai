import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
import { createShowAndTell } from "./showAndTell";
import { RecordingCard, TitlebarRecording } from "./RecordingCard";

afterEach(() => { cleanup(); vi.useRealTimers(); });
function setup() {
  const call = vi.fn().mockResolvedValue({ id: "w1", duration_s: 3 });
  const store = createShowAndTell(call as never, vi.fn() as never);
  store.applyState({ id: "w1", phase: "recording", elapsed_s: 0, level: 0.5 });
  return { call, store };
}
it("ticks every second from the recording start", () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(1_000_000));
  const { store } = setup();
  render(<RecordingCard walk={store.getSnapshot().walk!} store={store} />);
  expect(screen.getByText("00:00")).toBeTruthy();
  act(() => { vi.advanceTimersByTime(65_000); });
  expect(screen.getByText("01:05")).toBeTruthy();
});
it("Stop invokes show_and_tell_stop", () => {
  const { store, call } = setup();
  render(<RecordingCard walk={store.getSnapshot().walk!} store={store} />);
  act(() => { screen.getByRole("button", { name: /Stop/ }).click(); });
  expect(call).toHaveBeenCalledWith("show_and_tell_stop", { id: "w1" });
});
it("Cancel asks inline first, No keeps recording, Yes discards", () => {
  const { store, call } = setup();
  render(<RecordingCard walk={store.getSnapshot().walk!} store={store} />);
  act(() => { screen.getByRole("button", { name: "Cancel recording" }).click(); });
  expect(screen.getByText("Discard recording?")).toBeTruthy();
  expect(call).not.toHaveBeenCalled();
  act(() => { screen.getByRole("button", { name: "No" }).click(); });
  expect(screen.queryByText("Discard recording?")).toBeNull();
  act(() => { screen.getByRole("button", { name: "Cancel recording" }).click(); });
  act(() => { screen.getByRole("button", { name: "Yes" }).click(); });
  expect(call).toHaveBeenCalledWith("show_and_tell_cancel", { id: "w1" });
});
it("shows the region hint while selecting", () => {
  const store = createShowAndTell(vi.fn() as never, vi.fn() as never);
  store.applyState({ id: "w1", phase: "selecting" });
  render(<RecordingCard walk={store.getSnapshot().walk!} store={store} />);
  expect(screen.getByText(/Drag a region on screen/)).toBeTruthy();
});
it("shows the app hint while selecting in app mode, and what is being recorded", () => {
  const store = createShowAndTell(vi.fn() as never, vi.fn() as never);
  store.applyState({ id: "w1", phase: "selecting" });
  render(<RecordingCard walk={{ ...store.getSnapshot().walk!, mode: "app" }} store={store} />);
  expect(screen.getByText(/Click a window to record/)).toBeTruthy();
  cleanup();
  store.applyState({ id: "w1", phase: "recording", region: { x: 0, y: 0, width: 900, height: 600, scale: 2, kind: "window", window_id: 7, app_name: "Safari", title: "Inbox" } });
  render(<RecordingCard walk={store.getSnapshot().walk!} store={store} />);
  expect(screen.getByRole("status", { name: "Show and tell recording" }).getAttribute("title")).toContain("App: Safari — Inbox");
});
it("keeps a walk error visible on the pill", () => {
  const { store } = setup();
  store.applyState({ id: "w1", phase: "recording", error: "mic lost" });
  render(<RecordingCard walk={store.getSnapshot().walk!} store={store} />);
  expect(screen.getByRole("alert").textContent).toContain("mic lost");
});
it("TitlebarRecording renders only while enabled and recording", () => {
  const { store } = setup();
  const { rerender } = render(<TitlebarRecording enabled store={store} />);
  expect(screen.getByRole("status", { name: "Show and tell recording" })).toBeTruthy();
  rerender(<TitlebarRecording enabled={false} store={store} />);
  expect(screen.queryByRole("status")).toBeNull();
});
