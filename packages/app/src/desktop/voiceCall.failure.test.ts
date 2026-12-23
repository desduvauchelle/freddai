import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_DELAY_MS, VoiceCallController, failureLine, threadFailure, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

function setup(speak = true) {
  const spoken: string[] = [];
  const io: CallIo = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async (t: string) => { spoken.push(t); }), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async () => () => {}),
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak, mode: "queue" });
  const handle = (e: CallEvent) => c.handle(e);
  return { c, io, thread, spoken, handle };
}
const user = { id: "u1", role: "user", text: `status?${VOICE_CALL_SUFFIX}` };

async function sendOne(t: ReturnType<typeof setup>) {
  await t.c.begin();
  t.c.observeThread({ busy: false, messages: [] });
  t.handle({ type: "segment", text: "status?" });
  await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
  t.c.observeThread({ busy: true, messages: [user] });
}

describe("voice call: failed agent turn", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("speaks and shows the failure, clears awaiting, and keeps the call live", async () => {
    const t = setup();
    await sendOne(t);
    expect(t.c.getSnapshot().response).toBe("thinking");
    t.c.observeThread({ busy: false, messages: [user], failed: "Tool crashed: exit 2\nstack..." });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.spoken).toEqual(["The agent hit an error: Tool crashed: exit 2"]);
    expect(t.c.getSnapshot().error).toBe("The agent hit an error: Tool crashed: exit 2");
    expect(t.c.getSnapshot().response).toBeUndefined();
    expect(t.c.getSnapshot().active).toBe(true);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("voice_call.turn_failed"));
    // Awaiting is cleared: a later reply to an old message is not read out, and the failure is not announced twice.
    t.c.observeThread({ busy: false, messages: [user, { id: "a1", role: "assistant", text: "<spoken>late</spoken>" }], failed: "Tool crashed: exit 2" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.spoken).toHaveLength(1);
  });

  it("says to switch model for quota and limit errors", async () => {
    const t = setup();
    await sendOne(t);
    t.c.observeThread({ busy: false, messages: [user], failed: "You've hit your usage limit. Try again at 5pm." });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.spoken).toEqual(["Your model hit its limit. Switch model in the composer and keep talking."]);
    for (const e of ["quota exceeded", "429 Too Many Requests", "Rate limit reached", "limit reached"]) expect(failureLine(e)).toContain("Switch model");
  });

  it("ignores a stale failure from before the send and shows the error when replies are not spoken", async () => {
    const t = setup(false);
    await t.c.begin();
    t.c.observeThread({ busy: false, messages: [{ id: "old", role: "user", text: "earlier" }], failed: "old quota" });
    t.handle({ type: "segment", text: "hello" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    // Sent, but the thread has not picked the message up yet: still the old failure.
    t.c.observeThread({ busy: false, messages: [{ id: "old", role: "user", text: "earlier" }], failed: "old quota" });
    expect(t.c.getSnapshot().error).toBeNull();
    t.c.observeThread({ busy: false, messages: [{ id: "old", role: "user", text: "earlier" }, { id: "u2", role: "user", text: "hello" }], failed: "quota hit" });
    expect(t.c.getSnapshot().error).toContain("Switch model");
    expect(t.spoken).toEqual([]);
  });

  it("threadFailure reads status and error", () => {
    expect(threadFailure({ status: "failed", error: "boom" })).toBe("boom");
    expect(threadFailure({ status: "failed", error: null })).toBe("The agent turn failed.");
    expect(threadFailure({ status: "done", error: "x" })).toBeUndefined();
  });
});
