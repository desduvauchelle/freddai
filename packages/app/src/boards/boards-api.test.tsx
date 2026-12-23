import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => false }));
import { createBoardsClient, useBoards, type BoardsClient } from "./boards-api";
import { makeBoard } from "./boards-test-utils";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const client = (list: BoardsClient["list"]): BoardsClient => ({ list, get: vi.fn(), refresh: vi.fn(), action: vi.fn(), pinToDashboard: vi.fn(), unpinFromDashboard: vi.fn(), setScope: vi.fn(), data: vi.fn() });

it("calls the host methods with the contract's names and params", async () => {
  const call = vi.fn(async () => ({}));
  const c = createBoardsClient(call as never);
  await c.list({ includeArchived: true }); await c.get("a", 3); await c.refresh("a"); await c.action("a", "rollback", 2); await c.action("a", "archive");
  await c.pinToDashboard("a"); await c.pinToDashboard("a", "large"); await c.unpinFromDashboard("a"); await c.setScope("a", { kind: "project", id: "p" });
  await c.data("a", "set", { key: "k", value: { n: 1 } }); await c.data("a", "usage"); await c.data("a", "sql", { query: "select ?", params: [1] });
  await c.get("a", undefined, { viewed: true }); await c.get("a", { viewed: false }); await c.get("a", 2, { viewed: false });
  expect(call.mock.calls).toEqual([["boards_list", { includeArchived: true }], ["boards_get", { id: "a", version: 3 }], ["boards_refresh", { id: "a" }],
    ["boards_action", { id: "a", action: "rollback", version: 2 }], ["boards_action", { id: "a", action: "archive" }],
    ["boards_action", { id: "a", action: "pin_dashboard" }], ["boards_action", { id: "a", action: "pin_dashboard", size: "large" }], ["boards_action", { id: "a", action: "unpin_dashboard" }], ["boards_set_scope", { id: "a", scope: { kind: "project", id: "p" } }],
    ["boards_data", { id: "a", op: "set", key: "k", value: { n: 1 } }], ["boards_data", { id: "a", op: "usage" }], ["boards_data", { id: "a", op: "sql", query: "select ?", params: [1] }],
    ["boards_get", { id: "a", viewed: true }], ["boards_get", { id: "a", viewed: false }], ["boards_get", { id: "a", version: 2, viewed: false }]]);
});

describe("useBoards", () => {
  it("loads boards and surfaces a load error until a retry succeeds", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const list = vi.fn().mockRejectedValueOnce("Mac is asleep").mockResolvedValue({ boards: [makeBoard()], revision: 1 });
    const c = client(list);
    const { result } = renderHook(() => useBoards(c, { active: true }));
    await waitFor(() => expect(result.current.error).toBe("Mac is asleep"));
    expect(result.current.unavailable).toBe(false);
    await act(async () => { await result.current.reload(); });
    expect(result.current.error).toBeNull();
    expect(result.current.boards).toHaveLength(1);
    warn.mockRestore();
  });
  it("treats an unknown host command as unavailable, loudly", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const list = vi.fn().mockRejectedValue("Unknown desktop command: boards_list");
    const c = client(list);
    const { result } = renderHook(() => useBoards(c, { active: true }));
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.error).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
  it("logs boards.unavailable_stale_host once with the raw error, polls slowly, and recovers when the host upgrades", async () => {
    vi.useFakeTimers();
    const raw = "Unknown host command: boards_list (the background host is still running the previous version)";
    const list = vi.fn().mockRejectedValue(raw);
    const log = vi.fn();
    const c = client(list);
    const { result, rerender } = renderHook(() => useBoards(c, { active: true, log }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.unavailable).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
    rerender(); rerender();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("boards.unavailable_stale_host", { error: raw });
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(list).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    list.mockResolvedValue({ boards: [makeBoard()], revision: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(result.current.unavailable).toBe(false);
    expect(result.current.boards).toHaveLength(1);
    list.mockRejectedValue(raw);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(log.mock.calls.filter(c => c[0] === "boards.unavailable_stale_host")).toHaveLength(2);
    expect(log.mock.calls.filter(c => c[0] === "boards.list_received")).toHaveLength(1);
  });
  it("falls back to a console warning that carries the event name when no logger is given", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = client(vi.fn().mockRejectedValue("Unknown host command: boards_list"));
    const { result } = renderHook(() => useBoards(c, { active: true }));
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(warn.mock.calls.filter(call => String(call[0]).includes("boards.unavailable_stale_host"))).toHaveLength(1);
    warn.mockRestore();
  });
  it("polls every 5 s while active and every 2 s while a board is refreshing", async () => {
    vi.useFakeTimers();
    const list = vi.fn().mockResolvedValue({ boards: [makeBoard()], revision: 1 });
    const c = client(list);
    renderHook(() => useBoards(c, { active: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(list).toHaveBeenCalledTimes(2);
    cleanup();
    const list2 = vi.fn().mockResolvedValue({ boards: [makeBoard({ status: "refreshing" })], revision: 1 });
    const c2 = client(list2);
    renderHook(() => useBoards(c2, { active: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const before = list2.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(4100); });
    expect(list2.mock.calls.length - before).toBeGreaterThanOrEqual(2);
  });
});
