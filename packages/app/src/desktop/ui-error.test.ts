import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ on: true, invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => undefined) }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => tauri.on, invoke: tauri.invoke }));
import { installGlobalUiErrorLogging, reportUiError, resetGlobalUiErrorLoggingForTests, safeStringify } from "./ui-error";

beforeEach(() => { tauri.on = true; tauri.invoke.mockReset(); tauri.invoke.mockResolvedValue(undefined); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe("safeStringify", () => {
  it("handles circular references, BigInt and Error objects", () => {
    const a: Record<string, unknown> = { n: 1n };
    a.self = a;
    const out = JSON.parse(safeStringify({ a, err: new TypeError("boom") }));
    expect(out.a.n).toBe("1n");
    expect(out.a.self).toBe("[Circular]");
    expect(out.err.name).toBe("TypeError");
    expect(out.err.message).toBe("boom");
    expect(typeof out.err.stack).toBe("string");
  });
  it("truncates with a marker", () => {
    const out = safeStringify({ big: "x".repeat(500) }, 100);
    expect(out.length).toBeLessThan(200);
    expect(out).toContain("[truncated");
  });
});

describe("reportUiError", () => {
  it("logs to the console and the native log with scope, message and extra", () => {
    reportUiError("scope.a", new Error("bad"), { itemId: "i1", componentStack: "\n at X" });
    expect(console.error).toHaveBeenCalledWith("ev=ui.error", "scope.a", expect.any(Error), expect.objectContaining({ itemId: "i1" }));
    const [cmd, args] = tauri.invoke.mock.calls[0]!;
    expect(cmd).toBe("ui_error_log");
    const payload = JSON.parse((args as { payload: string }).payload);
    expect(payload).toMatchObject({ ev: "ui.error", scope: "scope.a", message: "bad", componentStack: "\n at X", extra: { itemId: "i1" } });
    expect(typeof payload.at).toBe("string");
  });
  it("never throws when invoke rejects or throws", async () => {
    tauri.invoke.mockRejectedValueOnce(new Error("no such command"));
    expect(() => reportUiError("s", new Error("x"))).not.toThrow();
    await new Promise(r => setTimeout(r, 0));
    expect(console.error).toHaveBeenCalledWith("ev=ui.error_log_failed", "s", expect.any(Error));
    tauri.invoke.mockImplementationOnce(() => { throw new Error("sync"); });
    expect(() => reportUiError("s", new Error("x"))).not.toThrow();
  });
  it("only logs to the console outside Tauri", () => {
    tauri.on = false;
    reportUiError("s", "plain");
    expect(tauri.invoke).not.toHaveBeenCalled();
  });
});

describe("installGlobalUiErrorLogging", () => {
  it("reports window errors and unhandled rejections once, and skips start_dragging", () => {
    resetGlobalUiErrorLoggingForTests();
    installGlobalUiErrorLogging();
    installGlobalUiErrorLogging();
    window.dispatchEvent(new ErrorEvent("error", { error: new Error("boom"), message: "boom" }));
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    expect(JSON.parse((tauri.invoke.mock.calls[0]![1] as { payload: string }).payload).scope).toBe("window.error");
    const rejection = (reason: unknown) => { const e = new Event("unhandledrejection") as Event & { reason?: unknown }; e.reason = reason; window.dispatchEvent(e); };
    rejection(new Error("nope"));
    expect(tauri.invoke).toHaveBeenCalledTimes(2);
    expect(JSON.parse((tauri.invoke.mock.calls[1]![1] as { payload: string }).payload).scope).toBe("window.unhandledrejection");
    rejection(new Error("start_dragging refused"));
    expect(tauri.invoke).toHaveBeenCalledTimes(2);
  });
});
