import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCallFocus, resetCallFocusErrors, useCallFocusError, useMacCallFocus, useReportWindowFocus } from "./useCallFocus";
import { noFocus } from "../conversation/callFocus";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), handlers: new Map<string, (e: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (name: string, fn: (e: { payload: unknown }) => void) => { bridge.handlers.set(name, fn); return () => bridge.handlers.delete(name); } }));
const wire = (id: string) => ({ state: "thread", reason: null, thread_id: id, thread_title: `T ${id}`, project_id: "p", project_name: "P", also_visible: [], surface: "mac-main", captured_at_ms: 1, changed_to: null });

beforeEach(() => { bridge.invoke.mockReset(); bridge.handlers.clear(); resetCallFocusErrors(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("useMacCallFocus", () => {
  it("reads the current focus, then follows call-focus://changed", async () => {
    bridge.invoke.mockResolvedValue(wire("a"));
    const { result } = renderHook(() => useMacCallFocus(true));
    await waitFor(() => expect(result.current.getFocus()?.threadId).toBe("a"));
    expect(bridge.invoke).toHaveBeenCalledWith("call_focus_current");
    act(() => bridge.handlers.get("call-focus://changed")!({ payload: wire("b") }));
    expect(result.current.getFocus()?.threadId).toBe("b");
    expect(result.current.focus?.threadTitle).toBe("T b");
    expect(result.current.error).toBeNull();
  });
  it("shares the listener until the final reader unmounts and starts fresh on remount", async () => {
    bridge.invoke.mockResolvedValue(wire("a"));
    const first = renderHook(() => useMacCallFocus(true));
    const second = renderHook(() => useMacCallFocus(true));
    await waitFor(() => expect(second.result.current.focus?.threadId).toBe("a"));
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    first.unmount();
    act(() => bridge.handlers.get("call-focus://changed")!({ payload: wire("b") }));
    expect(second.result.current.getFocus()?.threadId).toBe("b");
    second.unmount();
    expect(bridge.handlers.size).toBe(0);
    const fresh = renderHook(() => useMacCallFocus(true));
    await waitFor(() => expect(fresh.result.current.getFocus()?.threadId).toBe("a"));
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
  });
  it("a rejected call_focus_current is none/unknown, logged once and surfaced", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    bridge.invoke.mockRejectedValue(new Error("boom"));
    const { result, rerender } = renderHook(() => useMacCallFocus(true));
    await waitFor(() => expect(result.current.error).toContain("boom"));
    expect(result.current.getFocus()).toMatchObject({ state: "none", reason: "unknown" });
    rerender();
    expect(error.mock.calls.filter(([n]) => n === "call_focus_error")).toHaveLength(1);
    error.mockRestore();
  });
  it("an unreadable event payload is none/unknown and logged", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    bridge.invoke.mockResolvedValue(wire("a"));
    const { result } = renderHook(() => useMacCallFocus(true));
    await waitFor(() => expect(result.current.getFocus()?.threadId).toBe("a"));
    act(() => bridge.handlers.get("call-focus://changed")!({ payload: { nonsense: true } }));
    expect(result.current.getFocus()).toMatchObject({ state: "none", reason: "unknown" });
    expect(error).toHaveBeenCalledWith("call_focus_error", expect.objectContaining({ where: "call-focus://changed" }));
    error.mockRestore();
  });
  it("disabled: no calls and no focus", () => {
    const { result } = renderHook(() => useMacCallFocus(false));
    expect(result.current.getFocus()).toBeNull();
    expect(bridge.invoke).not.toHaveBeenCalled();
  });
});

describe("useReportWindowFocus", () => {
  it("debounces, skips identical reports, and clears then re-reports when the accounts change", async () => {
    vi.useFakeTimers();
    bridge.invoke.mockResolvedValue(undefined);
    const home = noFocus("home");
    const { rerender } = renderHook(({ focus, epoch }) => useReportWindowFocus(focus, true, epoch), { initialProps: { focus: home, epoch: "a" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(bridge.invoke).toHaveBeenCalledWith("call_focus_report", { focus: expect.objectContaining({ state: "none", reason: "home" }) });
    rerender({ focus: { ...home }, epoch: "a" });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    rerender({ focus: home, epoch: "a|b" });
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(bridge.invoke.mock.calls.map(c => c[0])).toEqual(["call_focus_report", "call_focus_clear", "call_focus_report"]);
  });
  it("a failing report is logged loudly and retried on the next change", async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    bridge.invoke.mockRejectedValue(new Error("nope"));
    renderHook(() => useReportWindowFocus(noFocus("home"), true, "a"));
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(error).toHaveBeenCalledWith("call_focus_error", expect.objectContaining({ where: "call_focus_report" }));
    const err = renderHook(() => useCallFocusError());
    expect(err.result.current).toContain("nope");
    error.mockRestore();
  });
  it("clearCallFocus invokes call_focus_clear", async () => {
    bridge.invoke.mockResolvedValue(undefined);
    await clearCallFocus();
    expect(bridge.invoke).toHaveBeenCalledWith("call_focus_clear");
  });
});
