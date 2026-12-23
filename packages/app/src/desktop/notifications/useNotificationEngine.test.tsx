import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import type { Session } from "@freddai/shared/agent/types";
import { DEFAULT_NOTIFICATION_SETTINGS, NOTIFICATION_SETTINGS_EVENT, NOTIFY_EVENT, setLastPushFailure, getLastPushFailure } from "./notifications";
import { useNotificationEngine } from "./useNotificationEngine";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
const session = (status: string): Session => ({ id: "t1", project: "p", account: "a", title: "Thread A", status, updated: 1, provider_id: null, messages: [], pending: null, error: null });
const focus = (v: boolean) => vi.spyOn(document, "hasFocus").mockReturnValue(v);

const TOAST_SETTINGS = { ...DEFAULT_NOTIFICATION_SETTINGS, presentation: "toast" as const };
beforeEach(() => {
  setLastPushFailure(null);
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "notifications_settings") return TOAST_SETTINGS;
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return undefined;
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.mocked(invoke).mockReset(); });

function setup(enabled = true, activeThreadId: string | null = null) {
  return renderHook(({ sessions }) => useNotificationEngine({ sessions, enabled, activeThreadId }), { initialProps: { sessions: [session("running")] } });
}

it("does not toast the thread the user is already looking at", async () => {
  focus(true);
  const h = setup(true, session("running").id);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  h.rerender({ sessions: [session("done")] });
  expect(h.result.current.toasts).toHaveLength(0);
});

it("uses a native notification, not a toast, by default when focused", async () => {
  focus(true);
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "notifications_settings") return DEFAULT_NOTIFICATION_SETTINGS;
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return undefined;
  });
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_show_native", expect.objectContaining({ title: "Thread A" })));
  expect(h.result.current.toasts).toHaveLength(0);
});

it("adds a toast when a thread finishes while focused (toast mode)", async () => {
  focus(true);
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  h.rerender({ sessions: [session("done")] });
  expect(h.result.current.toasts).toHaveLength(1);
  expect(h.result.current.toasts[0]).toMatchObject({ kind: "threadDone", threadId: "t1" });
});

it("uses a native notification when unfocused", async () => {
  focus(false);
  vi.mocked(invoke).mockImplementation(async (cmd: string) => cmd === "companion_devices" ? { pending: null, devices: [] } : cmd === "notifications_settings" ? DEFAULT_NOTIFICATION_SETTINGS : undefined);
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_show_native", expect.objectContaining({ title: "Thread A" })));
  expect(h.result.current.toasts).toHaveLength(0);
});

it("falls back to a toast when the native notification fails", async () => {
  focus(false);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "notifications_show_native") throw new Error("nope");
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return DEFAULT_NOTIFICATION_SETTINGS;
  });
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(h.result.current.toasts).toHaveLength(1));
});

it("falls back to a toast when native fails while focused (default mode)", async () => {
  focus(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "notifications_show_native") throw new Error("nope");
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return DEFAULT_NOTIFICATION_SETTINGS;
  });
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(h.result.current.toasts).toHaveLength(1));
});

it("reports the outcome to the NOTIFY_EVENT callback (native ok, native failure, toast)", async () => {
  focus(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  let native: "ok" | "fail" = "ok";
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "notifications_show_native") { if (native === "fail") throw new Error("nope"); return undefined; }
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return DEFAULT_NOTIFICATION_SETTINGS;
  });
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  const send = () => new Promise<any>(resolve => { window.dispatchEvent(new CustomEvent(NOTIFY_EVENT, { detail: { kind: "test", title: "T", body: "B", onResult: resolve } })); });
  expect(await send()).toEqual({ via: "native" });
  native = "fail";
  expect(await send()).toEqual({ via: "toast", error: "Error: nope" });
  await waitFor(() => expect(h.result.current.toasts).toHaveLength(1));
  expect("onResult" in h.result.current.toasts[0]).toBe(false);
});

it("routes NOTIFY_EVENT to a toast", async () => {
  focus(true);
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  act(() => { window.dispatchEvent(new CustomEvent(NOTIFY_EVENT, { detail: { kind: "test", title: "Test", body: "Hello" } })); });
  expect(h.result.current.toasts).toMatchObject([{ kind: "test", title: "Test" }]);
});

it("does nothing when disabled", async () => {
  focus(true);
  const h = setup(false);
  h.rerender({ sessions: [session("done")] });
  await new Promise(r => setTimeout(r, 20));
  expect(invoke).not.toHaveBeenCalled();
  expect(h.result.current.toasts).toHaveLength(0);
});

const pushCalls = () => vi.mocked(invoke).mock.calls.filter(c => c[0] === "companion_push_notify");

it("pushes to the phone on thread done even when focused and active", async () => {
  focus(true);
  const h = setup(true, "t1");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  h.rerender({ sessions: [session("done")] });
  expect(invoke).toHaveBeenCalledWith("companion_push_notify", expect.objectContaining({ kind: "threadDone", threadId: "t1" }));
});

it("does not push when phonePush is off", async () => {
  focus(true);
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return { ...TOAST_SETTINGS, phonePush: false };
  });
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [session("done")] });
  expect(pushCalls()).toHaveLength(0);
});

async function runDone(stored: Record<string, unknown>) {
  focus(true);
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return { ...TOAST_SETTINGS, ...stored };
  });
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [session("done")] });
  return h;
}

it("phone kind off + desktop kind on: desktop notification, no push", async () => {
  const h = await runDone({ phoneThreadDone: false });
  expect(h.result.current.toasts).toHaveLength(1);
  expect(pushCalls()).toHaveLength(0);
});

it("desktop kind off + phone kind on: push, no desktop notification", async () => {
  const h = await runDone({ threadDone: false, phoneThreadDone: true });
  expect(h.result.current.toasts).toHaveLength(0);
  expect(pushCalls()).toHaveLength(1);
});

it("phone master off: no push even with the phone kind on", async () => {
  await runDone({ phonePush: false, phoneThreadDone: true });
  expect(pushCalls()).toHaveLength(0);
});

it("migration: phone kind absent in stored settings follows the desktop value", async () => {
  // Stored settings predate the phone kinds: threadDone off on desktop means no push either.
  const { phoneNeedsApproval: _a, phoneThreadDone: _b, phoneThreadFailed: _c, ...legacy } = { ...TOAST_SETTINGS, threadDone: false } as Record<string, unknown>;
  focus(true);
  vi.mocked(invoke).mockImplementation(async (cmd: string) => cmd === "companion_devices" ? { pending: null, devices: [] } : legacy);
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  expect(h.result.current.settings.phoneThreadDone).toBe(false);
  expect(h.result.current.settings.phoneThreadFailed).toBe(true);
});

it("toasts a rejected phone push once per distinct reason", async () => {
  focus(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "companion_push_notify") throw new Error("relay down");
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return TOAST_SETTINGS;
  });
  const h = setup(true, "t1");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(h.result.current.toasts.filter(t => t.title === "Phone notification failed")).toHaveLength(1));
  expect(h.result.current.toasts[0].body).toBe("relay down");
  h.rerender({ sessions: [session("running")] });
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(pushCalls()).toHaveLength(2));
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });
  expect(h.result.current.toasts.filter(t => t.title === "Phone notification failed")).toHaveLength(1);
});

const failBodies = (h: { result: { current: { toasts: { title: string; body: string }[] } } }) => h.result.current.toasts.filter(t => t.title === "Phone notification failed").map(t => t.body);
function pushMock(report: () => unknown) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "companion_push_notify") { const r = report(); if (r instanceof Error) throw r; return r; }
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return TOAST_SETTINGS;
  });
}
const relayDown = (error: string) => () => ({ sent: 0, skipped: 0, failures: [{ device: "iPhone", error }] });

it("gives an actionable notification for an old relay and stops retrying it", async () => {
  focus(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  pushMock(relayDown("Unknown route"));
  const h = setup(true, "t1");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(failBodies(h)).toHaveLength(1));
  expect(failBodies(h)[0]).toContain("no push endpoint yet");
  expect(failBodies(h)[0]).toContain("services/relay");
  expect(getLastPushFailure()).toMatchObject({ error: "Unknown route", disabled: true });
  expect(warn).toHaveBeenCalledWith("[phone-push] disabled for this session: Unknown route");
  h.rerender({ sessions: [session("running")] });
  h.rerender({ sessions: [session("done")] });
  await act(async () => { await new Promise(r => setTimeout(r, 10)); });
  expect(pushCalls()).toHaveLength(1);
});

it("keeps retrying after a non-configuration push error", async () => {
  focus(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  pushMock(relayDown("connection refused"));
  const h = setup(true, "t1");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(failBodies(h)).toEqual(["iPhone: connection refused"]));
  expect(getLastPushFailure()).toMatchObject({ error: "connection refused", disabled: false });
  h.rerender({ sessions: [session("running")] });
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(pushCalls()).toHaveLength(2));
});

it("re-enables push after settings are saved again", async () => {
  focus(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  pushMock(relayDown("Push not configured"));
  const h = setup(true, "t1");
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(failBodies(h)[0]).toContain("FREDDAI_APNS_"));
  act(() => { window.dispatchEvent(new CustomEvent(NOTIFICATION_SETTINGS_EVENT, { detail: TOAST_SETTINGS })); });
  expect(getLastPushFailure()).toBeNull();
  h.rerender({ sessions: [session("running")] });
  h.rerender({ sessions: [session("done")] });
  await waitFor(() => expect(pushCalls()).toHaveLength(2));
});

const waiting = (): Session => ({ ...session("waiting"), pending: { id: 1, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } } });

it("never shows needsApproval as an in-app toast (toast mode); phone push still goes out", async () => {
  focus(false);
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [waiting()] });
  expect(h.result.current.toasts).toHaveLength(0);
  expect(invoke).not.toHaveBeenCalledWith("notifications_show_native", expect.anything());
  expect(invoke).toHaveBeenCalledWith("companion_push_notify", expect.objectContaining({ kind: "needsApproval", threadId: "t1" }));
});

it("sends needsApproval natively by default and does not toast it when the native notification fails", async () => {
  focus(false);
  vi.spyOn(console, "error").mockImplementation(() => {});
  let fail = false;
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "notifications_show_native") { if (fail) throw new Error("nope"); return undefined; }
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return DEFAULT_NOTIFICATION_SETTINGS;
  });
  const h = setup();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [waiting()] });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_show_native", expect.objectContaining({ title: "Thread A" })));
  expect(h.result.current.toasts).toHaveLength(0);
  fail = true;
  h.rerender({ sessions: [session("running")] });
  h.rerender({ sessions: [waiting()] });
  await waitFor(() => expect(console.error).toHaveBeenCalledWith("notifications: native notification failed", expect.anything()));
  expect(h.result.current.toasts).toHaveLength(0);
});

// Notifications for a thread with a live voice call are dropped: the reply is already spoken.
const nativeCalls = () => vi.mocked(invoke).mock.calls.filter(c => c[0] === "notifications_show_native");
const sess = (id: string, status: string): Session => ({ ...session(status), id, title: `Thread ${id}` });
async function callSetup(inCallThreads: ReadonlySet<string>) {
  focus(false);
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "notifications_settings") return DEFAULT_NOTIFICATION_SETTINGS;
    if (cmd === "companion_devices") return { pending: null, devices: [] };
    return undefined;
  });
  const h = renderHook(
    ({ sessions, inCall }) => useNotificationEngine({ sessions, enabled: true, activeThreadId: null, inCallThreads: inCall }),
    { initialProps: { sessions: [sess("chief", "running"), sess("other", "running")], inCall: inCallThreads } },
  );
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  return h;
}
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 10)); });

it("before a call: a chief thread finishing gets a banner and a phone push", async () => {
  const h = await callSetup(new Set());
  h.rerender({ sessions: [sess("chief", "done"), sess("other", "running")], inCall: new Set() });
  await waitFor(() => expect(nativeCalls()).toHaveLength(1));
  expect(pushCalls()).toEqual([["companion_push_notify", expect.objectContaining({ kind: "threadDone", threadId: "chief" })]]);
});

it("during a call: the chief thread's done and failed are dropped (no banner, toast or push)", async () => {
  vi.spyOn(console, "debug").mockImplementation(() => {});
  const inCall = new Set(["chief"]);
  const h = await callSetup(inCall);
  h.rerender({ sessions: [sess("chief", "done"), sess("other", "running")], inCall });
  h.rerender({ sessions: [sess("chief", "running"), sess("other", "running")], inCall });
  h.rerender({ sessions: [sess("chief", "failed"), sess("other", "running")], inCall });
  await flush();
  expect(nativeCalls()).toHaveLength(0);
  expect(pushCalls()).toHaveLength(0);
  expect(h.result.current.toasts).toHaveLength(0);
  expect(console.debug).toHaveBeenCalledWith(expect.stringContaining("notification.suppressed_in_call"));
});

it("during a call: another thread's done is notified as normal", async () => {
  const inCall = new Set(["chief"]);
  const h = await callSetup(inCall);
  h.rerender({ sessions: [sess("chief", "running"), sess("other", "done")], inCall });
  await waitFor(() => expect(nativeCalls()).toHaveLength(1));
  expect(nativeCalls()[0][1]).toMatchObject({ title: "Thread other" });
  expect(pushCalls()).toEqual([["companion_push_notify", expect.objectContaining({ kind: "threadDone", threadId: "other" })]]);
});

it("after the call ends: new chief completions notify again and nothing suppressed fires late", async () => {
  vi.spyOn(console, "debug").mockImplementation(() => {});
  const inCall = new Set(["chief"]);
  const h = await callSetup(inCall);
  h.rerender({ sessions: [sess("chief", "done"), sess("other", "running")], inCall });
  await flush();
  expect(nativeCalls()).toHaveLength(0);
  h.rerender({ sessions: [sess("chief", "done"), sess("other", "running")], inCall: new Set() }); // hangup: same sessions, no replay
  await flush();
  expect(nativeCalls()).toHaveLength(0);
  expect(pushCalls()).toHaveLength(0);
  h.rerender({ sessions: [sess("chief", "running"), sess("other", "running")], inCall: new Set() });
  h.rerender({ sessions: [sess("chief", "done"), sess("other", "running")], inCall: new Set() });
  await waitFor(() => expect(nativeCalls()).toHaveLength(1));
  expect(pushCalls()).toHaveLength(1);
});

it("toast presentation: an in-call chief thread adds no toast", async () => {
  focus(true);
  vi.spyOn(console, "debug").mockImplementation(() => {});
  const inCall = new Set(["chief"]);
  const h = renderHook(({ sessions }) => useNotificationEngine({ sessions, enabled: true, activeThreadId: null, inCallThreads: inCall }), { initialProps: { sessions: [sess("chief", "running")] } });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_settings"));
  await act(async () => { await Promise.resolve(); });
  h.rerender({ sessions: [sess("chief", "done")] });
  expect(h.result.current.toasts).toHaveLength(0);
});
