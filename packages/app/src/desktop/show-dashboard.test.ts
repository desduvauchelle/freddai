import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  handler: null as null | ((e: { payload: { nonce: number } }) => void),
  toastInfo: vi.fn(),
  report: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (_n: string, h: (e: { payload: { nonce: number } }) => void) => { bridge.handler = h; return () => { bridge.handler = null; }; } }));
vi.mock("@freddai/ui/components/sonner", () => ({ toast: { info: bridge.toastInfo } }));
vi.mock("./ui-error", () => ({ reportUiError: bridge.report }));
import { RELOADED_NOTICE, useShowDashboard } from "./show-dashboard";

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
beforeEach(() => { bridge.handler = null; bridge.invoke.mockReset().mockResolvedValue(false); bridge.toastInfo.mockReset(); bridge.report.mockReset(); });
afterEach(cleanup);

it("goes home, then acks with the event nonce", async () => {
  const order: string[] = [];
  const go = vi.fn(() => { order.push("home"); });
  bridge.invoke.mockImplementation(async cmd => { order.push(cmd); return false; });
  renderHook(() => useShowDashboard(go));
  await flush();
  act(() => bridge.handler!({ payload: { nonce: 7 } }));
  expect(go).toHaveBeenCalledTimes(1);
  expect(bridge.invoke).toHaveBeenCalledWith("dashboard_home_ack", { nonce: 7 });
  expect(order.indexOf("home")).toBeLessThan(order.indexOf("dashboard_home_ack"));
});

it("uses the latest callback without re-registering the listener", async () => {
  const first = vi.fn(), second = vi.fn();
  const view = renderHook(({ cb }) => useShowDashboard(cb), { initialProps: { cb: first } });
  await flush();
  const handler = bridge.handler;
  view.rerender({ cb: second });
  expect(bridge.handler).toBe(handler);
  act(() => bridge.handler!({ payload: { nonce: 1 } }));
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledTimes(1);
});

it("does not ack and reports when the callback throws", async () => {
  renderHook(() => useShowDashboard(() => { throw new Error("nav broke"); }));
  await flush();
  act(() => bridge.handler!({ payload: { nonce: 3 } }));
  expect(bridge.report).toHaveBeenCalledWith("show-dashboard", expect.any(Error), { nonce: 3 });
  expect(bridge.invoke).not.toHaveBeenCalledWith("dashboard_home_ack", expect.anything());
});

it("shows one notice and reports when the window was reloaded for lack of an ack", async () => {
  bridge.invoke.mockImplementation(async cmd => cmd === "dashboard_take_recovery");
  renderHook(() => useShowDashboard(() => {}));
  await flush();
  expect(bridge.toastInfo).toHaveBeenCalledExactlyOnceWith(RELOADED_NOTICE, expect.anything());
  expect(bridge.report).toHaveBeenCalledWith("dashboard.recovered_by_reload", expect.any(Error));
});

it("tolerates missing native commands", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  bridge.invoke.mockRejectedValue(new Error("command not found"));
  renderHook(() => useShowDashboard(() => {}));
  await flush();
  act(() => bridge.handler!({ payload: { nonce: 1 } }));
  await flush();
  expect(err).toHaveBeenCalledWith("ev=show_dashboard.take_recovery_failed", expect.any(Error));
  expect(err).toHaveBeenCalledWith("ev=show_dashboard.ack_failed", 1, expect.any(Error));
  err.mockRestore();
});
