import { describe, expect, it } from "vitest";
import type { Session } from "@freddai/shared/agent/types";
import { DEFAULT_NOTIFICATION_SETTINGS, phonePushEnabled, resolveNotificationSettings } from "./notifications";
import { deriveCompanionNotifications, deriveThreadEvents, deriveThreadNotifications } from "./deriveNotifications";

const S = DEFAULT_NOTIFICATION_SETTINGS;
const session = (o: Partial<Session> = {}): Session => ({ id: "t1", project: "p", account: "a", title: "My thread", status: "running", updated: 1, provider_id: null, messages: [], pending: null, error: null, ...o });

describe("deriveThreadNotifications", () => {
  it("returns nothing on first observation", () => {
    expect(deriveThreadNotifications(null, [session({ status: "done" })], S, 1)).toEqual([]);
  });
  it("running -> done emits threadDone with threadId", () => {
    const [n] = deriveThreadNotifications([session()], [session({ status: "done" })], S, 5);
    expect(n).toMatchObject({ kind: "threadDone", threadId: "t1", title: "My thread", body: "Finished", id: "threadDone:t1:5" });
  });
  it("falls back to the host summary when the thread has no messages loaded", () => {
    const summary = { message_count: 2, user_message_count: 1, first_user_text: "hi", last_assistant_text: "Summary says done", last_message_at: 1 };
    const [n] = deriveThreadNotifications([session()], [session({ status: "done", messages: [], summary })], S, 1);
    expect(n.body).toBe("Summary says done");
  });
  it("uses last assistant message as body", () => {
    const [n] = deriveThreadNotifications([session()], [session({ status: "done", messages: [{ id: "1", role: "assistant", text: "All set" }] })], S, 1);
    expect(n.body).toBe("All set");
  });
  it("running -> waiting with pending emits needsApproval", () => {
    const pending = { request: { subtype: "x", tool_name: "Bash", input: {} } };
    const [n] = deriveThreadNotifications([session()], [session({ status: "waiting", pending })], S, 1);
    expect(n).toMatchObject({ kind: "needsApproval", body: "Needs your approval: Bash" });
  });
  it("waiting without pending emits nothing", () => {
    expect(deriveThreadNotifications([session()], [session({ status: "waiting" })], S, 1)).toEqual([]);
  });
  it("-> failed emits threadFailed with error body", () => {
    const [n] = deriveThreadNotifications([session()], [session({ status: "failed", error: "boom" })], S, 1);
    expect(n).toMatchObject({ kind: "threadFailed", body: "boom" });
  });
  it("disabled kind emits nothing", () => {
    expect(deriveThreadNotifications([session()], [session({ status: "done" })], { ...S, threadDone: false }, 1)).toEqual([]);
  });
  it("skips archived and deleted", () => {
    expect(deriveThreadNotifications([session()], [session({ status: "done", archived: true })], S, 1)).toEqual([]);
    expect(deriveThreadNotifications([session()], [session({ status: "done", deleted_at: 3 })], S, 1)).toEqual([]);
  });
  it("new session appearing as done emits nothing", () => {
    expect(deriveThreadNotifications([], [session({ status: "done" })], S, 1)).toEqual([]);
  });
  it("leaves scheduled turns to the routine's notification policy, including on reused threads", () => {
    const ordinary = session();
    const quiet = session({ status: "done", options: { scheduled: true, routine_turn: true } });
    expect(deriveThreadEvents([ordinary], [quiet], 1)).toEqual([]);
    const interactive = session({ schedule_id: "routine", status: "done" });
    expect(deriveThreadEvents([ordinary], [interactive], 1)).toHaveLength(1);
    const triggered = session({ status: "done", options: { scheduled: true } });
    expect(deriveThreadEvents([ordinary], [triggered], 1)).toHaveLength(1);
  });
});

describe("deriveCompanionNotifications", () => {
  const empty = { pending: null, devices: [] };
  it("first observation emits nothing", () => {
    expect(deriveCompanionNotifications(null, { pending: { id: "p", name: "X" }, devices: [] }, S, 1)).toEqual([]);
  });
  it("pending appears -> pairingRequest, same id again -> nothing", () => {
    const next = { pending: { id: "p", name: "Pixel" }, devices: [] };
    const [n] = deriveCompanionNotifications(empty, next, S, 1);
    expect(n).toMatchObject({ kind: "pairingRequest", title: "Phone wants to pair", body: '"Pixel" is waiting for your approval' });
    expect(deriveCompanionNotifications(next, next, S, 2)).toEqual([]);
  });
  it("device added and removed -> deviceChanges", () => {
    const withDevice = { devices: [{ id: "d", name: "iPhone" }] };
    expect(deriveCompanionNotifications(empty, withDevice, S, 1)).toMatchObject([{ kind: "deviceChanges", body: "iPhone paired" }]);
    expect(deriveCompanionNotifications(withDevice, empty, S, 1)).toMatchObject([{ kind: "deviceChanges", body: "iPhone removed" }]);
  });
  it("respects disabled kinds", () => {
    expect(deriveCompanionNotifications(empty, { devices: [{ id: "d", name: "x" }] }, { ...S, deviceChanges: false }, 1)).toEqual([]);
  });
});

describe("phone vs desktop settings", () => {
  it("deriveThreadEvents ignores desktop toggles; deriveThreadNotifications honours them", () => {
    const off = { ...S, threadDone: false };
    expect(deriveThreadEvents([session()], [session({ status: "done" })], 1)).toHaveLength(1);
    expect(deriveThreadNotifications([session()], [session({ status: "done" })], off, 1)).toEqual([]);
  });
  it("phonePushEnabled needs the master and the phone kind, not the desktop kind", () => {
    expect(phonePushEnabled({ ...S, threadDone: false }, "threadDone")).toBe(true);
    expect(phonePushEnabled({ ...S, phoneThreadDone: false }, "threadDone")).toBe(false);
    expect(phonePushEnabled({ ...S, phonePush: false }, "threadDone")).toBe(false);
  });
  it("migration: absent phone kinds default to the desktop value, stored ones win", () => {
    const r = resolveNotificationSettings({ threadDone: false, threadFailed: true, phoneThreadFailed: false, phoneNeedsApproval: null });
    expect(r).toMatchObject({ phoneThreadDone: false, phoneThreadFailed: false, phoneNeedsApproval: true });
  });
});

describe("private threads", () => {
  it("never produce a thread event", () => {
    const prev = [session({ private: true })];
    expect(deriveThreadEvents(prev, [session({ private: true, status: "done" })], 1)).toEqual([]);
    expect(deriveThreadEvents(prev, [session({ private: true, status: "failed", error: "boom" })], 1)).toEqual([]);
    const pending = { id: "r", method: "can_use_tool", request_id: "r", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } } as unknown as Session["pending"];
    expect(deriveThreadEvents(prev, [session({ private: true, status: "waiting", pending })], 1)).toEqual([]);
  });
});
