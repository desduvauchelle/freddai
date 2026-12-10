import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { DEFAULT_NOTIFICATION_SETTINGS, NOTIFY_EVENT } from "../../notifications/notifications";
import { makeProposal } from "../fixture-proposals";
import { useScoutNotifications, type UseScoutNotificationsOptions } from "./useScoutNotifications";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
const seen = vi.fn();
const listener = (e: Event) => { seen((e as CustomEvent).detail); (e as CustomEvent).detail.onResult?.({ via: "toast" }); };
beforeEach(() => {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "notifications_settings" ? DEFAULT_NOTIFICATION_SETTINGS : undefined));
  window.addEventListener(NOTIFY_EVENT, listener);
});
afterEach(() => { window.removeEventListener(NOTIFY_EVENT, listener); cleanup(); seen.mockReset(); vi.mocked(invoke).mockReset(); });

const hist: never[] = [];
const opts = (o: Partial<UseScoutNotificationsOptions> = {}): UseScoutNotificationsOptions => ({
  enabled: true, dataReady: true, proposals: [], history: hist, proposalsLoaded: true, sources: [], buckets: [{ id: "b1", name: "Ads" }],
  onOpen: vi.fn(), fallbackToast: vi.fn(), ...o,
});
const pending = (id: string) => makeProposal({ id, item_id: `i-${id}`, state: "pending", bucket_id: "b1" });

it("baselines existing proposals, then announces new ones once, with an Open action", async () => {
  const onOpen = vi.fn();
  const h = renderHook((p: UseScoutNotificationsOptions) => useScoutNotifications(p), { initialProps: opts({ onOpen, proposals: [pending("p1")] }) });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  h.rerender(opts({ onOpen, proposals: [pending("p1")], history: [] })); // history arrives: baseline completes
  h.rerender(opts({ onOpen, proposals: [pending("p1"), pending("p2")], history: [] }));
  await waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
  expect(seen.mock.calls[0][0]).toMatchObject({ kind: "scoutApprovalWaiting", body: "1 email waiting for approval in Ads" });
  seen.mock.calls[0][0].action.onClick();
  expect(onOpen).toHaveBeenCalledWith("to_check");
  h.rerender(opts({ onOpen, proposals: [pending("p1"), pending("p2")], history: [] }));
  expect(seen).toHaveBeenCalledTimes(1);
});

it("a disabled instance (settings window or sample data) never emits", async () => {
  const h = renderHook((p: UseScoutNotificationsOptions) => useScoutNotifications(p), { initialProps: opts({ enabled: false }) });
  h.rerender(opts({ enabled: false, proposals: [pending("p1")], history: [] }));
  h.rerender(opts({ enabled: false, proposals: [pending("p1"), pending("p2")], history: [] }));
  await new Promise(r => setTimeout(r, 30));
  expect(seen).not.toHaveBeenCalled();
});

it("with two enabled instances only one emits", async () => {
  const a = renderHook((p: UseScoutNotificationsOptions) => useScoutNotifications(p), { initialProps: opts() });
  const b = renderHook((p: UseScoutNotificationsOptions) => useScoutNotifications(p), { initialProps: opts() });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  for (const h of [a, b]) { h.rerender(opts({ history: [] })); h.rerender(opts({ history: [], proposals: [pending("p7")] })); }
  await waitFor(() => expect(seen).toHaveBeenCalled());
  await new Promise(r => setTimeout(r, 30));
  expect(seen).toHaveBeenCalledTimes(1);
});

it("shows an in-app toast and logs when the engine does not answer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
  window.removeEventListener(NOTIFY_EVENT, listener);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const fallbackToast = vi.fn();
  const h = renderHook((p: UseScoutNotificationsOptions) => useScoutNotifications(p), { initialProps: opts({ fallbackToast }) });
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await vi.advanceTimersByTimeAsync(10);
  h.rerender(opts({ fallbackToast, history: [] }));
  h.rerender(opts({ fallbackToast, history: [], proposals: [pending("p1")] }));
  await vi.advanceTimersByTimeAsync(4500);
  expect(fallbackToast).toHaveBeenCalledWith(expect.objectContaining({ body: "1 email waiting for approval in Ads" }));
  expect(err).toHaveBeenCalledWith("[scout-notify] no_engine_reply", expect.any(String));
  vi.useRealTimers(); err.mockRestore();
});
