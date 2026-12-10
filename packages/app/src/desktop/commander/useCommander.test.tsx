import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ActivityEntry, CommanderState } from "./api";

const api = vi.hoisted(() => ({ state: vi.fn(), todos: vi.fn(), proposals: vi.fn(), activity: vi.fn(), managerEnsure: vi.fn() }));
vi.mock("./api", () => ({ commanderApi: api }));
import { useCommander } from "./useCommander";

const managerScope = { kind: "manager", projectId: "alpha", projectName: "Alpha" } as const;
const state = (over: Partial<CommanderState> = {}): CommanderState => ({
  project: { id: "mgr-alpha", name: "Alpha manager", path: "/m", objective: null, account: null, model: null }, thread_id: null, status: { needs_you: 0, running: 0, done_today: 0 }, manages: "alpha", ...over,
});
const entry: ActivityEntry = { at: "2026-12-06T09:00:00Z", tool: "freddai_start_task", args_summary: "x", decision: "executed", ok: true };

beforeEach(() => { api.state.mockResolvedValue(null); api.todos.mockResolvedValue([]); api.proposals.mockResolvedValue([]); api.activity.mockResolvedValue([entry]); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("a manager that does not exist yet is not an error: state null, exists false, project id passed", async () => {
  const { result } = renderHook(() => useCommander({ scope: managerScope }));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current).toMatchObject({ state: null, exists: false, error: "", proposals: [], todos: [] });
  expect(api.state).toHaveBeenCalledWith("alpha");
  expect(api.todos).toHaveBeenCalledWith("alpha");
  expect(api.proposals).toHaveBeenCalledWith("alpha");
  expect(api.activity).not.toHaveBeenCalled();
});

it("the default scope is the commander: no project argument and exists is always true", async () => {
  api.state.mockResolvedValue(state({ manages: null }));
  const { result } = renderHook(() => useCommander());
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(api.state).toHaveBeenCalledWith(undefined);
  expect(result.current.exists).toBe(true);
});

it("ensure creates the manager and exposes it", async () => {
  api.managerEnsure.mockResolvedValue(state());
  const { result } = renderHook(() => useCommander({ scope: managerScope }));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  api.state.mockResolvedValue(state());
  await act(async () => { await result.current.ensure(); });
  expect(api.managerEnsure).toHaveBeenCalledWith("alpha");
  await waitFor(() => expect(result.current.exists).toBe(true));
  expect(result.current.state?.manages).toBe("alpha");
});

it("ensure failures are loud: error is set and the promise rejects", async () => {
  api.managerEnsure.mockRejectedValue(new Error("no account"));
  const { result } = renderHook(() => useCommander({ scope: managerScope }));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  await act(async () => { await expect(result.current.ensure()).rejects.toThrow("no account"); });
  expect(result.current.error).toContain("no account");
});

it("activity is only polled while the flag is on, and its failure is reported separately", async () => {
  const { result, rerender } = renderHook(({ on }) => useCommander({ scope: managerScope, activity: on }), { initialProps: { on: false } });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(api.activity).not.toHaveBeenCalled();
  rerender({ on: true });
  await waitFor(() => expect(result.current.activity).toEqual([entry]));
  expect(api.activity).toHaveBeenCalledWith({ project: "alpha", limit: 200 });
  api.activity.mockRejectedValue(new Error("log unreadable"));
  await act(async () => { await result.current.refresh(); });
  expect(result.current.activityError).toContain("log unreadable");
  expect(result.current.error).toBe("");
});
