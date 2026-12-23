/** `observeThread` returns early in many states; each distinct reason is logged once (not per poll) so a silent reply path is diagnosable. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceCallController, clearListenSessions, type CallEvent, type CallIo, type CallThread, type ThreadView } from "./voiceCall";
import { setVoiceLogMirror } from "../conversation/voiceLog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

function setup() {
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  setVoiceLogMirror((event, fields) => { logs.push({ event, fields }); });
  let handler: (e: CallEvent) => void = () => {};
  const io: CallIo = {
    duplex: true, start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: vi.fn(async h => { handler = h; return () => {}; }),
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: false, mode: "queue" });
  const skips = () => logs.filter(l => l.event === "voice_observe_skip").map(l => l.fields.reason);
  return { c, skips, emit: (e: CallEvent) => handler(e) };
}
const view = (over: Partial<ThreadView> = {}): ThreadView => ({ busy: false, messages: [], ...over });

describe("observeThread early returns", () => {
  afterEach(() => { setVoiceLogMirror(null); clearListenSessions(); });

  it("logs a skip reason once per change, with the engine state, not on every poll", async () => {
    const t = setup();
    t.c.observeThread(view());
    t.c.observeThread(view({ busy: true }));
    t.c.observeThread(view());
    expect(t.skips()).toEqual(["call_inactive"]);

    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.observeThread(view());
    t.c.observeThread(view());
    expect(t.skips()).toEqual(["call_inactive", "not_awaiting_reply"]);
  });
});
