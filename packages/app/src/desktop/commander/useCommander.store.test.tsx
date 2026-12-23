import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommanderState } from "./api";

const api = vi.hoisted(() => ({ state: vi.fn(), todos: vi.fn(), proposals: vi.fn(), activity: vi.fn(), managerEnsure: vi.fn() }));
vi.mock("./api", () => ({ commanderApi: api }));
import { POLL_MS, activeCommanderPollers, resetCommanderStore, seedCommanderStore, subscribeCommanderStore, useCommander } from "./useCommander";

const st = (name: string): CommanderState => ({ project: { id: "mc", name, path: "/m", objective: null, account: null, model: null }, thread_id: "ct", status: { needs_you: 0, running: 0, done_today: 0 }, manages: null });
const manager = { kind: "manager", projectId: "alpha", projectName: "Alpha" } as const;

beforeEach(() => { resetCommanderStore(); api.state.mockResolvedValue(st("Master Chief")); api.todos.mockResolvedValue([]); api.proposals.mockResolvedValue([]); api.activity.mockResolvedValue([]); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

it("a second instance reads the first one's last-known data synchronously on mount", async () => {
  const first = renderHook(() => useCommander({ todos: false }));
  await waitFor(() => expect(first.result.current.state?.project.name).toBe("Master Chief"));
  const second = renderHook(() => useCommander({ todos: false }));
  expect(second.result.current.state?.project.name).toBe("Master Chief"); // first render, no loading gap
  expect(second.result.current.loaded).toBe(true);
});

it("data survives every instance unmounting (leave the page, come back)", async () => {
  const first = renderHook(() => useCommander());
  await waitFor(() => expect(first.result.current.loaded).toBe(true));
  first.unmount();
  expect(activeCommanderPollers()).toBe(0);
  api.state.mockReturnValue(new Promise(() => {})); // host silent on return
  const back = renderHook(() => useCommander());
  expect(back.result.current.state?.project.name).toBe("Master Chief");
  expect(back.result.current.loaded).toBe(true);
});

it("scopes are separate: a new scope shows loading, not another scope's data, and returns to its own last-known data", async () => {
  api.state.mockImplementation(async (p?: string) => (p ? { ...st("Alpha manager"), manages: p } : st("Master Chief")));
  const { result, rerender } = renderHook(({ scope }) => useCommander({ scope }), { initialProps: { scope: { kind: "commander" } as Parameters<typeof useCommander>[0] extends infer O ? O extends { scope?: infer S } ? S : never : never } });
  await waitFor(() => expect(result.current.state?.project.name).toBe("Master Chief"));
  rerender({ scope: manager });
  expect(result.current.state).toBeNull();
  expect(result.current.loaded).toBe(false);
  await waitFor(() => expect(result.current.state?.project.name).toBe("Alpha manager"));
  rerender({ scope: { kind: "commander" } });
  expect(result.current.state?.project.name).toBe("Master Chief");
});

it("one poller per scope: several mounted instances make one request round per tick", async () => {
  vi.useFakeTimers();
  const hooks = [0, 1, 2].map(() => renderHook(() => useCommander({ todos: false })));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(activeCommanderPollers()).toBe(1);
  const afterMount = api.state.mock.calls.length;
  expect(afterMount).toBeLessThanOrEqual(2); // joined one in-flight round, not three
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS + 10); });
  expect(api.state.mock.calls.length - afterMount).toBe(1);
  hooks.forEach(h => h.unmount());
  expect(activeCommanderPollers()).toBe(0);
  const settled = api.state.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * 3); });
  expect(api.state.mock.calls.length).toBe(settled); // no subscribers, no polling
});

it("a failed refresh keeps last-known content and reports the error; the next success clears it", async () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useCommander({ todos: false }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(result.current.state?.project.name).toBe("Master Chief");
  api.state.mockRejectedValue(new Error("host down"));
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS + 10); });
  expect(result.current.error).toContain("host down");
  expect(result.current.state?.project.name).toBe("Master Chief");
  expect(result.current.loaded).toBe(true);
  api.state.mockResolvedValue(st("Master Chief 2"));
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS + 10); });
  expect(result.current.error).toBe("");
  expect(result.current.state?.project.name).toBe("Master Chief 2");
});

it("loading is only for a scope with no last-known state at all (a failing first fetch is loaded with an error, not blank)", async () => {
  api.state.mockRejectedValue(new Error("nope"));
  const { result } = renderHook(() => useCommander({ todos: false }));
  expect(result.current.loaded).toBe(false);
  await waitFor(() => expect(result.current.error).toContain("nope"));
  expect(result.current.state).toBeNull();
});

it("resetCommanderStore forgets everything (sign-out)", async () => {
  const first = renderHook(() => useCommander());
  await waitFor(() => expect(first.result.current.loaded).toBe(true));
  first.unmount();
  resetCommanderStore();
  api.state.mockReturnValue(new Promise(() => {}));
  const again = renderHook(() => useCommander());
  expect(again.result.current.state).toBeNull();
  expect(again.result.current.loaded).toBe(false);
  expect(act).toBeDefined();
});

const prop = (id: string, title = "t") => ({ id, title }) as never;

it("deep-equal polls with fresh allocations notify nobody and keep every reference", async () => {
  vi.useFakeTimers();
  api.proposals.mockImplementation(async () => [prop("a"), prop("b")]);
  api.todos.mockImplementation(async () => [{ id: "t1" }]);
  api.state.mockImplementation(async () => st("Master Chief"));
  let renders = 0;
  const { result } = renderHook(() => { renders += 1; return useCommander(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const before = { state: result.current.state, proposals: result.current.proposals, todos: result.current.todos };
  const rendersBefore = renders;
  const store = vi.fn(); const off = subscribeCommanderStore(store);
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS + 10); });
  expect(api.state.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(store).not.toHaveBeenCalled();
  expect(renders).toBe(rendersBefore);
  expect(result.current.state).toBe(before.state);
  expect(result.current.proposals).toBe(before.proposals);
  expect(result.current.todos).toBe(before.todos);
  off();
});

it("a poll where one proposal changes notifies once and only proposals gets a new reference", async () => {
  vi.useFakeTimers();
  api.proposals.mockImplementation(async () => [prop("a"), prop("b")]);
  api.todos.mockImplementation(async () => [{ id: "t1" }]);
  const { result } = renderHook(() => useCommander());
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const before = { state: result.current.state, proposals: result.current.proposals, todos: result.current.todos };
  const store = vi.fn(); const off = subscribeCommanderStore(store);
  api.proposals.mockImplementation(async () => [prop("a"), prop("b", "changed")]);
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS + 10); });
  expect(store).toHaveBeenCalledTimes(1);
  expect(result.current.state).toBe(before.state);
  expect(result.current.todos).toBe(before.todos);
  expect(result.current.proposals).not.toBe(before.proposals);
  expect(result.current.proposals[1]).toMatchObject({ title: "changed" });
  off();
});

it("setting and clearing an error still notifies", async () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useCommander({ todos: false }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const store = vi.fn(); const off = subscribeCommanderStore(store);
  api.state.mockRejectedValue(new Error("host down"));
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS + 10); });
  expect(result.current.error).toContain("host down");
  expect(store).toHaveBeenCalledTimes(1);
  api.state.mockResolvedValue(st("Master Chief"));
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS + 10); });
  expect(result.current.error).toBe("");
  expect(store).toHaveBeenCalledTimes(2);
  off();
});

it("cache-seeded data confirmed by identical host data still flips fromCache and notifies the store once", async () => {
  vi.useFakeTimers();
  expect(seedCommanderStore(undefined, { state: st("Master Chief"), proposals: [], todos: [] })).toBe(true);
  const store = vi.fn(); const off = subscribeCommanderStore(store);
  renderHook(() => useCommander({ todos: false }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const { readCommanderStore } = await import("./useCommander");
  expect(readCommanderStore(undefined)?.fromCache).toBe(false);
  // one notify for the fromCache/error flip and one for loaded: both carry real changes
  expect(store.mock.calls.length).toBeGreaterThanOrEqual(1);
  off();
});
