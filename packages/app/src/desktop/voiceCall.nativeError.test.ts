import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { SpeechEvent, SpeechOutput } from "../conversation/speechOutput";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

function setup() {
  const listeners = new Set<(e: SpeechEvent) => void>();
  const out: SpeechOutput = {
    kind: "satellite",
    speak: vi.fn(async () => {}), finish: vi.fn(async () => {}),
    stop: vi.fn(async () => {}), warm: vi.fn(async () => {}), release: vi.fn(async () => {}),
    subscribe: l => { listeners.add(l); return () => { listeners.delete(l); }; },
  };
  let handler: (e: CallEvent) => void = () => {};
  const io: CallIo = {
    pauseMicForPlayback: true,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    speech: out,
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: true, mode: "queue", local: true });
  return { c, io, out, thread, emit: (e: CallEvent) => handler(e) };
}
const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };

describe("voice call: native terminal error on the phone companion", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("ends the call, keeps the reason visible, and requests no more speech", async () => {
    const t = setup();
    await t.c.begin();
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "hi" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.c.observeThread({ busy: true, messages: [user] });
    t.emit({ type: "state", state: "error", error: "Audio session lost" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().active).toBe(false);
    expect(t.c.getSnapshot().error).toBe("Audio session lost");
    expect(t.out.stop).toHaveBeenCalled();
    // The Mac keeps answering the already-sent turn: none of it is spoken into the dead call.
    t.c.observeThread({ busy: true, messages: [user, { id: "a1", role: "assistant", text: "<spoken>Late reply.</spoken>" }] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.out.speak).not.toHaveBeenCalled();
    expect(t.io.speak).not.toHaveBeenCalled();
  });
});
