import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import { useProjectServers, type ProjectServerStatus } from "./useProjectServers";

const running: ProjectServerStatus = { configured: true, state: "running", managed: true, port: 5010, url: "http://localhost:5010/" };
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

describe("useProjectServers", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it("polls immediately and every interval, and pauses while the window is hidden", async () => {
    const invoke = vi.fn().mockResolvedValue({ p1: running });
    const { result } = renderHook(() => useProjectServers({ enabled: true, invoke, intervalMs: 5000 }));
    await flush();
    expect(invoke).toHaveBeenCalledWith("project_servers_status", {});
    expect(result.current.statuses.p1?.state).toBe("running");
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(invoke).toHaveBeenCalledTimes(2);

    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { vi.advanceTimersByTime(20000); });
    expect(invoke).toHaveBeenCalledTimes(2);
    hidden.mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("does not poll when disabled", async () => {
    const invoke = vi.fn().mockResolvedValue({});
    renderHook(() => useProjectServers({ enabled: false, invoke }));
    await act(async () => { vi.advanceTimersByTime(20000); });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("refreshes right after start and stop, using the returned status", async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "project_server_start") return { configured: true, state: "starting", port: 5010 };
      if (cmd === "project_server_stop") return { configured: true, state: "stopped" };
      return {};
    });
    const { result } = renderHook(() => useProjectServers({ enabled: true, invoke, intervalMs: 60000 }));
    await flush();
    invoke.mockClear();
    await act(async () => { await result.current.start("p1"); });
    expect(invoke).toHaveBeenNthCalledWith(1, "project_server_start", { project: "p1" });
    expect(invoke).toHaveBeenNthCalledWith(2, "project_servers_status", {});
    invoke.mockClear();
    await act(async () => { await result.current.stop("p1"); });
    expect(invoke).toHaveBeenNthCalledWith(1, "project_server_stop", { project: "p1" });
    expect(invoke).toHaveBeenNthCalledWith(2, "project_servers_status", {});
  });

  it("keeps a failed poll as a visible error and re-throws start/stop rejections", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "project_servers_status") throw "host_unavailable: no host";
      throw "project_server_not_managed: port 5010 is used by another process";
    });
    const { result } = renderHook(() => useProjectServers({ enabled: true, invoke }));
    await flush();
    expect(result.current.error).toBe("host_unavailable: no host");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("desktop.project_servers_status_failed"));
    await act(async () => {
      await expect(result.current.stop("p1")).rejects.toBe("project_server_not_managed: port 5010 is used by another process");
    });
    expect(invoke).toHaveBeenLastCalledWith("project_servers_status", {});
  });
});
