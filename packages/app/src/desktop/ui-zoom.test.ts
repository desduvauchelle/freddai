import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import { registerLocalZoom, runZoomCommand, zoomCommandForKey } from "./ui-zoom";

const unregister: Array<() => void> = [];
afterEach(() => { while (unregister.length) unregister.pop()!(); });

describe("runZoomCommand", () => {
  it("steps the app-wide level when no local zoom claims the command", async () => {
    const call = vi.fn().mockResolvedValue(1.1);
    expect(await runZoomCommand("in", call)).toBe("app");
    expect(call).toHaveBeenCalledWith("in");
  });

  it("lets a local zoom (PDF viewer) take the command and leaves the app level alone", async () => {
    const local = vi.fn().mockReturnValue(true);
    unregister.push(registerLocalZoom(local));
    const call = vi.fn();
    expect(await runZoomCommand("out", call)).toBe("local");
    expect(local).toHaveBeenCalledWith("out");
    expect(call).not.toHaveBeenCalled();
  });

  it("falls through to the app level when the local zoom declines (focus is elsewhere)", async () => {
    unregister.push(registerLocalZoom(() => false));
    const call = vi.fn().mockResolvedValue(0.9);
    expect(await runZoomCommand("reset", call)).toBe("app");
    expect(call).toHaveBeenCalledWith("reset");
  });

  it("stops asking a local zoom after it unregisters", async () => {
    const local = vi.fn().mockReturnValue(true);
    registerLocalZoom(local)();
    const call = vi.fn().mockResolvedValue(1);
    expect(await runZoomCommand("in", call)).toBe("app");
    expect(local).not.toHaveBeenCalled();
  });

  it("surfaces an app-level failure instead of swallowing it", async () => {
    await expect(runZoomCommand("in", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  });
});

describe("zoomCommandForKey", () => {
  const key = (over: Partial<KeyboardEvent>) => ({ key: "+", metaKey: true, ctrlKey: false, altKey: false, defaultPrevented: false, ...over });
  it("maps Cmd++ to zoom in", () => expect(zoomCommandForKey(key({}))).toBe("in"));
  it("ignores plain +, Ctrl/Alt chords, and keys another handler already took", () => {
    expect(zoomCommandForKey(key({ metaKey: false }))).toBeNull();
    expect(zoomCommandForKey(key({ ctrlKey: true }))).toBeNull();
    expect(zoomCommandForKey(key({ altKey: true }))).toBeNull();
    expect(zoomCommandForKey(key({ defaultPrevented: true }))).toBeNull();
  });
  it("leaves = - 0 to the menu accelerators", () => {
    for (const k of ["=", "-", "0"]) expect(zoomCommandForKey(key({ key: k }))).toBeNull();
  });
});
