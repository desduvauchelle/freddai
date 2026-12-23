import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { CALL_PRESENCE_BEAT_MS, resetCallPresenceWarning, useCallPresenceHeartbeat, useCallPresenceThreads } from "./callPresence";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

let emit: (threads: string[]) => void = () => {};
beforeEach(() => {
  resetCallPresenceWarning();
  vi.mocked(listen).mockImplementation((async (_name: string, cb: (e: { payload: { threads: string[] } }) => void) => { emit = threads => cb({ payload: { threads } }); return () => {}; }) as never);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.mocked(invoke).mockReset(); vi.mocked(listen).mockReset(); });
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(c => c[0] === cmd);

it("reads the initial set, follows changed events (phone-only call) and clears on hangup", async () => {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => cmd === "call_presence_threads" ? ["phone-call"] : undefined);
  const h = renderHook(() => useCallPresenceThreads(null));
  await waitFor(() => expect(h.result.current.has("phone-call")).toBe(true));
  act(() => emit(["chief"]));
  expect([...h.result.current]).toEqual(["chief"]);
  act(() => emit([]));
  expect(h.result.current.size).toBe(0);
});

it("warns once with a named event when presence is unavailable, and the local desktop call still counts", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(invoke).mockRejectedValue(new Error("no host"));
  vi.mocked(listen).mockRejectedValue(new Error("no events"));
  const h = renderHook(({ id }) => useCallPresenceThreads(id), { initialProps: { id: "chief" as string | null } });
  await waitFor(() => expect(warn).toHaveBeenCalled());
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain("call_presence.unavailable");
  expect(h.result.current.has("chief")).toBe(true);
  h.rerender({ id: null });
  expect(h.result.current.size).toBe(0);
});

it("heartbeat beats immediately and every 15 s, and ends on unmount", async () => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockResolvedValue(undefined);
  const h = renderHook(() => useCallPresenceHeartbeat("chief"));
  await act(async () => { await Promise.resolve(); });
  expect(calls("call_presence_beat")).toEqual([["call_presence_beat", { threadId: "chief" }]]);
  await act(async () => { await vi.advanceTimersByTimeAsync(CALL_PRESENCE_BEAT_MS * 2); });
  expect(calls("call_presence_beat")).toHaveLength(3);
  expect(calls("call_presence_end")).toHaveLength(0);
  h.unmount();
  await act(async () => { await Promise.resolve(); });
  expect(calls("call_presence_end")).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(CALL_PRESENCE_BEAT_MS * 2); });
  expect(calls("call_presence_beat")).toHaveLength(3);
});

it("heartbeat ends when the thread goes null or changes, and on pagehide", async () => {
  vi.mocked(invoke).mockResolvedValue(undefined);
  const h = renderHook(({ id }) => useCallPresenceHeartbeat(id), { initialProps: { id: "a" as string | null } });
  await act(async () => { await Promise.resolve(); });
  h.rerender({ id: "b" });
  await act(async () => { await Promise.resolve(); });
  expect(calls("call_presence_end")).toHaveLength(1);
  expect(calls("call_presence_beat").map(c => (c[1] as { threadId: string }).threadId)).toEqual(["a", "b"]);
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  await act(async () => { await Promise.resolve(); });
  expect(calls("call_presence_end")).toHaveLength(2);
  h.rerender({ id: null });
  await act(async () => { await Promise.resolve(); });
  expect(calls("call_presence_end")).toHaveLength(2); // already ended by pagehide
});
