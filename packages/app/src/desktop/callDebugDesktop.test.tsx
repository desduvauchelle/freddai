import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
import { useDesktopCallDebug } from "./callDebugDesktop";
import { callDebugSession, callDebugEvent, stopCallDebug } from "../conversation/callDebug";

afterEach(async () => { await stopCallDebug(); invoke.mockReset(); vi.restoreAllMocks(); });

describe("useDesktopCallDebug", () => {
  it("records the call when the Mac has debug on, and sends the final batch when it ends", async () => {
    invoke.mockImplementation(async (cmd: string) => cmd === "call_debug_state" ? { enabled: true, session: "d1" } : { accepted: 1 });
    const { rerender } = renderHook(({ active }) => useDesktopCallDebug(active), { initialProps: { active: true } });
    await waitFor(() => expect(callDebugSession()).toBe("d1"));
    callDebugEvent("desktop_thing", {});
    rerender({ active: false });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("call_debug_events", expect.objectContaining({ final: true })));
    expect(callDebugSession()).toBeNull();
  });
  it("does nothing when debug is off or no call is active", async () => {
    invoke.mockResolvedValue({ enabled: false, session: null });
    renderHook(() => useDesktopCallDebug(true));
    renderHook(() => useDesktopCallDebug(false));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(callDebugSession()).toBeNull();
  });
  it("survives an invoke that returns nothing", async () => {
    invoke.mockResolvedValue(undefined);
    renderHook(() => useDesktopCallDebug(true));
    await Promise.resolve();
    expect(callDebugSession()).toBeNull();
  });
});
