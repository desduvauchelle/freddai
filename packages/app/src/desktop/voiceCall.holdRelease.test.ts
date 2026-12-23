import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIC_PAUSE_TIMEOUT_MS, OPEN_UTTERANCE_IDLE_MS, REPLY_AFTER_READY_MS, REPLY_NO_REQUEST_MS, SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import { createSatelliteSpeech } from "../conversation/satelliteSpeech";
import type { SpeechEvent, SpeechOutput } from "../conversation/speechOutput";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
const reply = (text: string) => ({ id: "a1", role: "assistant", text });
const SPOKEN = "<spoken>All checks are green. Two files were changed.</spoken>";

type Opts = { noHold?: boolean; output?: SpeechOutput & { emit?(e: SpeechEvent): void }; setListening?: (on: boolean) => Promise<void> };

/** A satellite-style output whose hold is observable: how the gate ended (`released:true|false` or `rejected`). */
function holdOutput() {
  const listeners = new Set<(e: SpeechEvent) => void>();
  const log: string[] = [];
  const emit = (e: SpeechEvent) => listeners.forEach(l => l(e));
  const out: SpeechOutput & { emit(e: SpeechEvent): void } = {
    kind: "satellite",
    speak: vi.fn(async (_u: string, seq: number) => { log.push(`speak:${seq}`); }),
    holdPlayback: vi.fn((_u: string, until: Promise<boolean>) => { log.push("hold"); until.then(go => log.push(`released:${go}`), () => log.push("rejected")); }),
    finish: vi.fn(async () => { log.push("finish"); }),
    stop: vi.fn(async () => { log.push("stop"); }),
    warm: vi.fn(async () => {}), release: vi.fn(async () => {}),
    subscribe: l => { listeners.add(l); return () => { listeners.delete(l); }; },
    emit,
  };
  return { out, log };
}

function setup(opts: Opts = {}) {
  const held = holdOutput();
  if (opts.noHold) delete (held.out as { holdPlayback?: unknown }).holdPlayback;
  const out = opts.output ?? held.out;
  const log = held.log;
  let handler: (e: CallEvent) => void = () => {};
  const listening: boolean[] = [];
  const io: CallIo = {
    pauseMicForPlayback: true,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    setListening: vi.fn(async (l: boolean) => { listening.push(l); log.push(`listening:${l}`); if (opts.setListening) await opts.setListening(l); }),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    speech: out,
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: true, mode: "queue", local: true });
  return { c, io, out, log, listening, thread, emit: (e: CallEvent) => handler(e), speechEvent: (e: SpeechEvent) => held.out.emit(e) };
}
type T = ReturnType<typeof setup>;
async function ask(t: T) {
  t.c.observeThread({ busy: false, messages: [] });
  t.emit({ type: "segment", text: "hi" });
  await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
  t.c.observeThread({ busy: true, messages: [user] });
}
async function startReply(t: T) {
  await t.c.begin();
  await ask(t);
  t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
  await vi.advanceTimersByTimeAsync(0);
}
const never = () => new Promise<void>(() => {});
const logged = (event: string) => vi.mocked(console.info).mock.calls.map(c => String(c[0])).filter(l => l.startsWith(`${event} `)).map(l => JSON.parse(l.slice(event.length + 1)));

describe("reply playback hold always settles", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("reopens a paused phone after playback drains without a closing tag, then speaks only the continuation", async () => {
    const request = vi.fn(async (op: string) => op === "synthesize" ? { audio: btoa("RIFF"), audioMs: 100 } : { available: true });
    const play = vi.fn(async () => {});
    const output = createSatelliteSpeech({ request: request as never, deviceVoice: { speak: vi.fn(async () => {}), stop: vi.fn() }, playCallAudio: play, gapMs: 0 });
    const t = setup({ output });
    await t.c.begin();
    await ask(t);
    const prefix = "<spoken>The first sentence is ready. The second sentence is ready. The";
    t.c.observeThread({ busy: true, messages: [user, reply(prefix)] });
    await vi.advanceTimersByTimeAsync(20);
    expect(play).toHaveBeenCalledTimes(2);
    expect(t.listening.at(-1)).toBe(false);
    // A stream update can disappear from the phone's view while the agent is working.
    t.c.observeThread({ busy: true, messages: [user] });
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.listening.at(-1)).toBe(true);
    await vi.advanceTimersByTimeAsync(32200);
    expect(t.listening.at(-1)).toBe(true);
    expect(t.c.getSnapshot().speaking).toBe(false);
    t.c.observeThread({ busy: true, messages: [user, reply(prefix + " third sentence is ready.</spoken>")] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(play).toHaveBeenCalledTimes(3);
    expect(t.listening.slice(-2)).toEqual([false, true]);
  });

  it("never releases the mic over audio queued after a brief gap", async () => {
    const request = vi.fn(async (op: string) => op === "synthesize" ? { audio: btoa("RIFF"), audioMs: 100 } : { available: true });
    let finish!: () => void;
    const slow = new Promise<void>(resolve => { finish = resolve; });
    const play = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockReturnValueOnce(slow);
    const output = createSatelliteSpeech({ request: request as never, deviceVoice: { speak: vi.fn(async () => {}), stop: vi.fn() }, playCallAudio: play, gapMs: 0 });
    const t = setup({ output });
    await t.c.begin();
    await ask(t);
    const prefix = "<spoken>The first sentence is ready. The";
    t.c.observeThread({ busy: true, messages: [user, reply(prefix)] });
    await vi.advanceTimersByTimeAsync(500);
    t.c.observeThread({ busy: true, messages: [user, reply(prefix + " next sentence is longer. More")] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(play).toHaveBeenCalledTimes(2);
    expect(t.listening.at(-1)).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(1600);
    expect(t.listening.at(-1)).toBe(true);
  });

  it("REPRO: a reply whose id an earlier call had stopped is spoken, not silently dropped", async () => {
    // One satellite output for the whole app run; every call restarts utterance ids at call-1-1.
    const request = vi.fn(async (op: string) => op === "synthesize" ? { audio: btoa("RIFF"), mime: "audio/wav", audioMs: 100, genMs: 10 } : { available: true });
    const played: string[] = [];
    const satellite = createSatelliteSpeech({ request: request as never, deviceVoice: { speak: vi.fn(async () => {}), stop: vi.fn() }, playCallAudio: async () => { played.push("audio"); }, gapMs: 0 });
    // Call A: reply call-1-1 is superseded by reply call-1-2 (the satellite cancels the playing one and remembers its id as stopped).
    await satellite.speak("call-1-1", 0, "First reply.");
    satellite.holdPlayback!("call-1-2", Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(10);
    // Call B: a new controller on the same output; its first reply is call-1-1 again.
    request.mockClear(); played.length = 0;
    const t = setup({ output: satellite });
    await startReply(t);
    await vi.advanceTimersByTimeAsync(2000);
    expect(request.mock.calls.filter(c => c[0] === "synthesize").length).toBeGreaterThan(0);
    expect(played.length).toBeGreaterThan(0);
  });

  it("mic pause rejects: the gate rejects, the reply is aborted and the mic reopens", async () => {
    const t = setup({ setListening: async on => { if (!on) throw new Error("native pause failed"); } });
    await startReply(t);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.log).toContain("rejected");
    expect(t.listening).toContain(true);
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("mic pause never acknowledged: gate rejects after MIC_PAUSE_TIMEOUT_MS and the mic reopens", async () => {
    const t = setup({ setListening: on => on ? Promise.resolve() : never() });
    await startReply(t);
    await vi.advanceTimersByTimeAsync(MIC_PAUSE_TIMEOUT_MS - 100);
    expect(t.log).not.toContain("rejected");
    await vi.advanceTimersByTimeAsync(300);
    expect(t.log).toContain("rejected");
    expect(t.listening).toContain(true);
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("barge-in / stop while the mic pause is pending: gate settles false", async () => {
    const t = setup({ setListening: on => on ? Promise.resolve() : never() });
    await startReply(t);
    t.c.stopSpeaking();
    await vi.advanceTimersByTimeAsync(10);
    expect(t.log).toContain("released:false");
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("Just listen toggled while the mic pause is pending: gate settles false", async () => {
    const t = setup({ setListening: on => on ? Promise.resolve() : never() });
    await startReply(t);
    t.c.setListenOnly(true, "test");
    await vi.advanceTimersByTimeAsync(10);
    expect(t.log).toContain("released:false");
  });

  it("hang-up while the mic pause is pending: gate settles false", async () => {
    const t = setup({ setListening: on => on ? Promise.resolve() : never() });
    await startReply(t);
    await t.c.end("user");
    await vi.advanceTimersByTimeAsync(10);
    expect(t.log).toContain("released:false");
  });

  it("healthy reply: the gate releases with go = true and no hold timeout is logged", async () => {
    const t = setup();
    await startReply(t);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.log).toContain("released:true");
    t.speechEvent({ type: "start", utterance: "call-1-1" });
    await vi.advanceTimersByTimeAsync(REPLY_NO_REQUEST_MS + 1000);
    expect(logged("voice_reply_hold_timeout")).toEqual([]);
  });

  it("hold timeout: nothing requested within REPLY_NO_REQUEST_MS logs voice_reply_hold_timeout, abandons the reply and reopens the mic", async () => {
    const t = setup();
    await startReply(t); // the output never reports progress or start, as when it silently drops the utterance
    await vi.advanceTimersByTimeAsync(REPLY_NO_REQUEST_MS - 500);
    expect(t.c.getSnapshot().speaking).toBe(true);
    expect(logged("voice_reply_hold_timeout")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    const [event] = logged("voice_reply_hold_timeout");
    expect(event).toMatchObject({ utterance: "call-1-1", action: "abandon_reply", pendingStep: "none", gatePending: false, micPaused: true, synthRequested: false, audioReady: false });
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(t.listening.at(-1)).toBe(true);
    expect(t.out.stop).toHaveBeenCalled();
  });

  it("hold timeout: audio ready but never played within REPLY_AFTER_READY_MS", async () => {
    const t = setup();
    await startReply(t);
    t.speechEvent({ type: "progress", utterance: "call-1-1", stage: "requested", seq: 0 });
    await vi.advanceTimersByTimeAsync(2000);
    t.speechEvent({ type: "progress", utterance: "call-1-1", stage: "ready", seq: 0 });
    await vi.advanceTimersByTimeAsync(REPLY_AFTER_READY_MS - 200);
    expect(logged("voice_reply_hold_timeout")).toEqual([]);
    await vi.advanceTimersByTimeAsync(400);
    expect(logged("voice_reply_hold_timeout")[0]).toMatchObject({ synthRequested: true, audioReady: true });
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("watchdog: an open utterance of a closed spoken block that never requested or played anything is recovered", async () => {
    // Output without a hold (so no hold bound): `speak` accepts the chunks and then nothing ever happens.
    const t = setup({ noHold: true });
    await startReply(t);
    expect(t.c.getSnapshot().speaking).toBe(true);
    await vi.advanceTimersByTimeAsync(OPEN_UTTERANCE_IDLE_MS - 1500);
    expect(t.c.getSnapshot().speaking).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("voice_playback_stuck"));
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(t.listening.at(-1)).toBe(true);
  });
});
