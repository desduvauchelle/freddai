import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

import { apps, currentAppId, openApp } from "./registry";

describe("app registry", () => {
  beforeEach(() => { invoke.mockReset(); invoke.mockResolvedValue(undefined); });

  it("lists Freddai and Tucky (soon)", () => {
    expect(apps.map(a => [a.id, a.status])).toEqual([["freddai", "ready"], ["tucky", "soon"]]);
  });

  it("focuses the main window for Freddai", async () => {
    await openApp("freddai");
    expect(invoke).toHaveBeenCalledWith("focus_main_window");
  });

  it("refuses apps that are not available yet", async () => {
    await expect(openApp("tucky")).rejects.toThrow("Tucky is not available yet");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("propagates invoke failures", async () => {
    invoke.mockRejectedValueOnce("window failed");
    await expect(openApp("freddai")).rejects.toBe("window failed");
  });

  it("reads the current app from ?app=", () => {
    window.history.replaceState(null, "", "/?app=tucky");
    expect(currentAppId()).toBe("tucky");
    window.history.replaceState(null, "", "/");
    expect(currentAppId()).toBe("freddai");
  });
});
