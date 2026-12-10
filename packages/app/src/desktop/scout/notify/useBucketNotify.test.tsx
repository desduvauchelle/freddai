import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { DEFAULT_NOTIFICATION_SETTINGS, NOTIFY_EVENT } from "../../notifications/notifications";
import type { NotifyRecord } from "../auto-api";
import { BUCKET_NOTIFY_POLL_MS, pollBucketNotify, resetBucketNotifySession, useBucketNotify } from "./useBucketNotify";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
const S = DEFAULT_NOTIFICATION_SETTINGS;
const rec = (n: number): NotifyRecord => ({ id: `r${n}`, bucket_id: "b1", bucket_name: "Ads", item_id: `i${n}`, proposal_id: `p${n}`, step_id: "s1", sender: `Sender ${n}`, subject: `Subject ${n}`, at: n });
const seen = vi.fn();
let throwOnEmit = false;
const listener = (e: Event) => { seen((e as CustomEvent).detail); (e as CustomEvent).detail.onResult?.({ via: "toast" }); };
const mkApi = (records: NotifyRecord[][] | NotifyRecord[]) => {
  const queue = (Array.isArray(records[0]) || records.length === 0 ? records : [records]) as NotifyRecord[][];
  return { notifyPending: vi.fn(async () => ({ records: queue.length > 1 ? queue.shift()! : (queue[0] ?? []) })), notifyAck: vi.fn(async (ids: string[]) => ({ acked: ids.length })) };
};
const o = (api: ReturnType<typeof mkApi>) => ({ onOpen: vi.fn(), fallbackToast: vi.fn(), api });
let dispatch: ReturnType<typeof vi.spyOn>;
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetBucketNotifySession(); throwOnEmit = false;
  window.addEventListener(NOTIFY_EVENT, listener);
  const real = window.dispatchEvent.bind(window);
  dispatch = vi.spyOn(window, "dispatchEvent").mockImplementation(e => { if (throwOnEmit) throw new Error("engine down"); return real(e); });
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "notifications_settings" ? DEFAULT_NOTIFICATION_SETTINGS : undefined));
});
afterEach(() => { window.removeEventListener(NOTIFY_EVENT, listener); cleanup(); seen.mockReset(); vi.mocked(invoke).mockReset(); errors.mockRestore(); dispatch.mockRestore(); vi.useRealTimers(); });

it("one record shows sender + subject, opens the item, then acks", async () => {
  const api = mkApi([rec(1)]); const opts = o(api);
  await pollBucketNotify(opts, S);
  expect(seen).toHaveBeenCalledTimes(1);
  const d = seen.mock.calls[0][0];
  expect(d).toMatchObject({ kind: "scoutBucketNotify", title: "Sender 1", body: "Subject 1" });
  d.action.onClick();
  expect(opts.onOpen).toHaveBeenCalledWith({ kind: "item", itemId: "i1" });
  expect(api.notifyAck).toHaveBeenCalledWith(["r1"]);
});

it("three records give one grouped notification and ack all three", async () => {
  const api = mkApi([rec(1), rec(2), rec(3)]);
  await pollBucketNotify(o(api), S);
  expect(seen).toHaveBeenCalledTimes(1);
  expect(seen.mock.calls[0][0]).toMatchObject({ title: "Scout: 3 emails" });
  expect(api.notifyAck).toHaveBeenCalledWith(["r1", "r2", "r3"]);
});

it("a disabled kind is acked and not notified", async () => {
  const api = mkApi([rec(1)]);
  await pollBucketNotify(o(api), { ...S, scoutBucketNotify: false });
  expect(seen).not.toHaveBeenCalled();
  expect(api.notifyAck).toHaveBeenCalledWith(["r1"]);
});

it("an emit failure is not acked, is logged, and is retried on the next poll", async () => {
  const api = mkApi([rec(1)]);
  throwOnEmit = true;
  await pollBucketNotify(o(api), S);
  expect(api.notifyAck).not.toHaveBeenCalled();
  expect(errors).toHaveBeenCalledWith("scout-notify.emit_failed", expect.any(String));
  throwOnEmit = false;
  await pollBucketNotify(o(api), S);
  expect(seen).toHaveBeenCalledTimes(1);
  expect(api.notifyAck).toHaveBeenCalledWith(["r1"]);
});

it("an ack failure is logged and never produces a second notification", async () => {
  const api = mkApi([rec(1)]);
  api.notifyAck.mockRejectedValueOnce(new Error("host gone"));
  const opts = o(api);
  await pollBucketNotify(opts, S);
  expect(errors).toHaveBeenCalledWith("scout-notify.ack_failed", "host gone");
  await pollBucketNotify(opts, S);
  expect(seen).toHaveBeenCalledTimes(1);
  expect(api.notifyAck).toHaveBeenCalledTimes(2);
});

it("a record id returned twice is notified once", async () => {
  const api = mkApi([[rec(1), rec(1)], [rec(1)]]);
  await pollBucketNotify(o(api), S);
  await pollBucketNotify(o(api), S);
  expect(seen).toHaveBeenCalledTimes(1);
  expect(seen.mock.calls[0][0]).toMatchObject({ title: "Sender 1" });
});

it("a failing pending call is logged loudly and acks nothing", async () => {
  const api = mkApi([]);
  api.notifyPending.mockRejectedValueOnce(new Error("rpc down"));
  await pollBucketNotify(o(api), S);
  expect(errors).toHaveBeenCalledWith("scout-notify.poll_failed", "rpc down");
  expect(api.notifyAck).not.toHaveBeenCalled();
});

it("the hook polls on mount and on a 15 second interval while live", async () => {
  const intervals: { fn: () => void; ms: number }[] = [];
  const spy = vi.spyOn(window, "setInterval").mockImplementation(((fn: () => void, ms: number) => { intervals.push({ fn, ms }); return 1; }) as never);
  const api = mkApi([[rec(1)], [rec(2)]]);
  renderHook(() => useBucketNotify({ enabled: true, dataReady: true, ...o(api) }));
  const settle = () => act(async () => { await new Promise(r => setTimeout(r, 20)); });
  await settle();
  expect(api.notifyPending).toHaveBeenCalledTimes(1);
  const poll = intervals.find(i => i.ms === BUCKET_NOTIFY_POLL_MS);
  expect(poll).toBeDefined();
  poll!.fn();
  await settle();
  expect(api.notifyPending).toHaveBeenCalledTimes(2);
  spy.mockRestore();
});

it("sample data, the settings instance and a not-ready pane never poll", async () => {
  const api = mkApi([rec(1)]);
  renderHook(() => useBucketNotify({ enabled: false, dataReady: true, ...o(api) }));
  renderHook(() => useBucketNotify({ enabled: true, dataReady: false, ...o(api) }));
  await new Promise(r => setTimeout(r, 40));
  expect(api.notifyPending).not.toHaveBeenCalled();
});
