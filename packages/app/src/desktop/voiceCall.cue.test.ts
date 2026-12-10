import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIC_REOPEN_DELAY_MS, SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { LocalVoiceStatus } from "./localVoice";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const cue = vi.hoisted(() => ({ play: vi.fn(() => true), prime: vi.fn(), enabled: true }));
vi.mock("../conversation/ackCue", async importOriginal => ({
  ...(await importOriginal<typeof import("../conversation/ackCue")>()),
  playAckCue: cue.play, primeAckCue: cue.prime,
  loadAckCue: () => cue.enabled, saveAckCue: (on: boolean) => { cue.enabled = on; },
}));

const ready: LocalVoiceStatus = { enabled: true, setup: "ready", setupStep: null, setupError: null, voice: { id: "v", name: "Ada", attribution: "A" }, voices: [], engine: "ready", engineError: null };
const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
const reply = (text: string) => ({ id: "a1", role: "assistant", text });

function setup(opts: { speak?: boolean } = {}) {
  const calls: string[] = [];
  let handler: (e: CallEvent) => void = () => {};
  const local = {
    status: vi.fn(async () => ready), warm: vi.fn(async () => {}),
    speak: vi.fn(async (s: { seq: number; text: string; join?: string; textTs?: number }) => { calls.push(`speak:${s.seq}:${s.text}`); }),
    finish: vi.fn(async () => { calls.push("finish"); }), stop: vi.fn(async () => { calls.push("local-stop"); }), release: vi.fn(async () => {}),
  };
  const io: CallIo = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    setListening: vi.fn(async (l: boolean) => { calls.push(`listening:${l}`); }),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }), local,
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: opts.speak ?? false, mode: "queue", local: true });
  const emit = (e: CallEvent) => handler(e);
  /** One captured user segment, the way the desktop engine reports it. */
  const segmentEnds = async () => { emit({ type: "state", state: "speech" }); emit({ type: "state", state: "transcribing" }); await vi.advanceTimersByTimeAsync(0); };
  return { c, io, local, thread, calls, emit, segmentEnds };
}
type T = ReturnType<typeof setup>;
async function ask(t: T) {
  t.c.observeThread({ busy: false, messages: [] });
  t.emit({ type: "segment", text: "hi" });
  await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
  t.c.observeThread({ busy: true, messages: [user] });
}

describe("acknowledgement cue", () => {
  beforeEach(() => {
    vi.useFakeTimers(); localStorage.clear(); cue.play.mockClear(); cue.prime.mockClear(); cue.play.mockReturnValue(true); cue.enabled = true;
    vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("logs every microphone open and close with its reason", async () => {
    const t = setup();
    await t.c.begin();
    await t.segmentEnds();
    await vi.advanceTimersByTimeAsync(600);
    const lines = vi.mocked(console.info).mock.calls.map(c => String(c[0])).filter(l => l.startsWith("voice_listening "));
    expect(lines.map(l => JSON.parse(l.slice("voice_listening ".length)))).toMatchObject([{ on: false, reason: "cue_pause" }, { on: true, reason: "cue_resume" }]);
  });

  it("keeps the mic closed when one utterance ends while the next reply is already queued (host tts-end events)", async () => {
    cue.enabled = false;
    const t = setup({ speak: true });
    await t.c.begin();
    await ask(t);
    const first = reply("<spoken>First answer.</spoken>");
    t.c.observeThread({ busy: false, messages: [user, first] });
    await vi.advanceTimersByTimeAsync(0);
    t.emit({ type: "tts-start" });
    const user2 = { id: "u2", role: "user", text: `again${VOICE_CALL_SUFFIX}` };
    t.emit({ type: "segment", text: "again" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.c.observeThread({ busy: false, messages: [user, first, user2, { id: "a2", role: "assistant", text: "<spoken>Second answer.</spoken>" }] });
    await vi.advanceTimersByTimeAsync(0);
    t.emit({ type: "tts-end" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(true);
    expect(t.calls).not.toContain("listening:true");
    t.emit({ type: "tts-end" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(t.calls).not.toContain("listening:true");
    await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS);
    expect(t.calls).toContain("listening:true");
  });

  it("primes the audio context at call start, and plays once when the engine goes speech -> transcribing", async () => {
    const t = setup();
    await t.c.begin();
    expect(cue.prime).toHaveBeenCalledTimes(1);
    await t.segmentEnds();
    expect(cue.play).toHaveBeenCalledTimes(1);
    // Same segment reported again (e.g. a repeated state event) does not play a second cue.
    t.emit({ type: "state", state: "transcribing" });
    await vi.advanceTimersByTimeAsync(0);
    expect(cue.play).toHaveBeenCalledTimes(1);
  });

  it("plays again for the next captured segment", async () => {
    const t = setup();
    await t.c.begin();
    await t.segmentEnds();
    await vi.advanceTimersByTimeAsync(2000);
    await t.segmentEnds();
    expect(cue.play).toHaveBeenCalledTimes(2);
  });

  it("the phone transport's segment-end event plays it too, once", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "segment-end" });
    t.emit({ type: "segment-end" });
    expect(cue.play).toHaveBeenCalledTimes(1);
  });

  it("does not play when the call will not speak replies", async () => {
    // Host Mac local voice always speaks; a plain (non-local) call with speak off is the "will not speak" case.
    let handler: (e: CallEvent) => void = () => {};
    const io: CallIo = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: vi.fn(async h => { handler = h; return () => {}; }) };
    const c = new VoiceCallController(io, () => ({ isBusy: () => false, stopTurn: async () => {}, sendText: async () => {} }), { speak: false, mode: "queue" });
    await c.begin();
    handler({ type: "state", state: "speech" }); handler({ type: "state", state: "transcribing" }); handler({ type: "segment-end" });
    expect(cue.play).not.toHaveBeenCalled();
    expect(io.setListening).not.toHaveBeenCalled();
  });

  it("respects the Acknowledgement sound setting, live", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setAckCue(false);
    expect(t.c.getSnapshot().ackCue).toBe(false);
    await t.segmentEnds();
    expect(cue.play).not.toHaveBeenCalled();
    t.c.setAckCue(true);
    await vi.advanceTimersByTimeAsync(1000);
    await t.segmentEnds();
    expect(cue.play).toHaveBeenCalledTimes(1);
  });

  it("does not play while the reply is being spoken or when the cue could not be played (no mic pause then)", async () => {
    const t = setup();
    await t.c.begin();
    cue.play.mockReturnValueOnce(false);
    await t.segmentEnds();
    expect(t.calls.filter(c => c.startsWith("listening"))).toEqual([]);
  });

  it("keeps the mic closed for the cue plus a short tail so the cue is not heard as speech, then reopens it", async () => {
    const t = setup();
    await t.c.begin();
    await t.segmentEnds();
    expect(t.calls).toEqual(["listening:false"]);
    await vi.advanceTimersByTimeAsync(449);
    expect(t.calls).toEqual(["listening:false"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls).toEqual(["listening:false", "listening:true"]);
    // The engine's own "paused" while the cue holds the mic is not shown as the user's pause.
    const again = setup(); await again.c.begin(); await again.segmentEnds();
    again.emit({ type: "state", state: "paused" });
    expect(again.c.getSnapshot().engine).toBe("transcribing");
  });

  it("first audio waits for the end of the cue (at most 300 ms)", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    await t.segmentEnds();
    await vi.advanceTimersByTimeAsync(100);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>All checks are green now.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(199);
    expect(t.local.speak).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.local.speak).toHaveBeenCalledTimes(1);
  });

  it("no delay when the cue is already over by the time the reply is ready", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    await t.segmentEnds();
    await vi.advanceTimersByTimeAsync(1000);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>All checks are green now.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).toHaveBeenCalledTimes(1);
  });

  it("Stop / barge-in during the cue wait cancels the wait and the speech", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    await t.segmentEnds();
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>All checks are green now.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(true);
    t.c.stopSpeaking();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.local.stop).toHaveBeenCalled();
    expect(t.local.speak).not.toHaveBeenCalled();
  });

  it("hanging up during the cue wait cancels it too", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    await t.segmentEnds();
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>All checks are green now.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    await t.c.end();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.local.speak).not.toHaveBeenCalled();
  });
});

describe("timing logs and chunk fields", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); cue.enabled = false; vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("sends join and textTs to the speech io, omits join for seq 0, and logs one voice_chunk line per chunk", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const t = setup();
    await t.c.begin();
    await ask(t); // the turn is sent at this fake time
    await vi.advanceTimersByTimeAsync(500);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>I fixed the")] });
    await vi.advanceTimersByTimeAsync(350);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>I fixed the failing test, and")] });
    await vi.advanceTimersByTimeAsync(350);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>I fixed the failing test, and the rest passes now. ")] });
    await vi.advanceTimersByTimeAsync(0);
    const sent = t.local.speak.mock.calls.map(c => c[0]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ seq: 0, text: "I fixed the failing test," });
    expect(sent[0]).not.toHaveProperty("join");
    expect(typeof sent[0].textTs).toBe("number");
    expect(sent[1]).toMatchObject({ seq: 1, text: "and the rest passes now.", join: "clause" });
    expect(sent[1].textTs).toBeGreaterThan(sent[0].textTs!);
    const lines = info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith("voice_chunk "));
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0].slice("voice_chunk ".length));
    expect(first).toMatchObject({ seq: 0, chars: 25, join: null, sinceFirstTextMs: 350, textToSendMs: 350 });
    expect(first.utterance).toMatch(/^call-/);
    expect(first.sinceTurnSentMs).toBeGreaterThanOrEqual(500);
    const second = JSON.parse(lines[1].slice("voice_chunk ".length));
    expect(second).toMatchObject({ seq: 1, join: "clause", sinceFirstTextMs: 700, textToSendMs: 350 });
  });

  it("logs voice_played when the host reports a played chunk", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const t = setup();
    await t.c.begin();
    t.emit({ type: "local-played", played: { utterance: "call-1-1", seq: 1, gapBeforeMs: 305, underrun: true, underrunMs: 80, textToAudioMs: 950 } });
    expect(info).toHaveBeenCalledWith(`voice_played ${JSON.stringify({ utterance: "call-1-1", seq: 1, gapBeforeMs: 305, underrun: true, underrunMs: 80, textToAudioMs: 950 })}`);
  });
});
