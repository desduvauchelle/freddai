/**
 * Phone voice barge-in: native keeps an echo-cancelled mic open through a reply and PAUSES the reply itself when the user speaks over it.
 * JS decides: real speech (abandon, send the text as the next turn) or a false alarm (resume the same paused reply).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BARGE_IN_NO_SEGMENT_MS, BARGE_IN_VERDICT_MS, VoiceCallController, type CallEvent, type CallFile, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { SpeechEvent, SpeechOutput } from "../conversation/speechOutput";
import type { Attachment } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
const reply = (text: string) => ({ id: "a1", role: "assistant", text });
const SPOKEN = "<spoken>All checks are green. Two files were changed.</spoken>";
const TEXT = "Stop, do something else instead.";
const file: CallFile = { path: "/tmp/a/a.png", name: "a.png", mime: "image/png", bytes: 10 };

function setup(opts: { resumeFails?: boolean; noResume?: boolean } = {}) {
  const listeners = new Set<(e: SpeechEvent) => void>();
  const out: SpeechOutput = {
    kind: "satellite",
    speak: vi.fn(async () => {}),
    holdPlayback: vi.fn((_u: string, _until: Promise<boolean>) => {}),
    finish: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    warm: vi.fn(async () => {}), release: vi.fn(async () => {}),
    subscribe: l => { listeners.add(l); return () => { listeners.delete(l); }; },
  };
  let handler: (e: CallEvent) => void = () => {};
  const listening: boolean[] = [];
  const io: CallIo = {
    duplex: true, pauseMicForPlayback: true,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    setListening: vi.fn(async (l: boolean) => { listening.push(l); }),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    speech: out,
  };
  if (!opts.noResume) io.bargeInResume = vi.fn(async (_reason: string) => { if (opts.resumeFails) throw new Error("native refused"); });
  const state = { busy: false };
  const uploads: { resolve: () => void }[] = [];
  const thread: CallThread = {
    isBusy: () => state.busy, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async (_t: string, _a?: Attachment[]) => {}),
    uploadAttachment: vi.fn(() => new Promise<Attachment>(resolve => { uploads.push({ resolve: () => resolve({ id: "att-a", name: "a.png", bytes: 10, mime: "image/png", sha256: "x" }) }); })),
    discardAttachments: vi.fn(),
  };
  const c = new VoiceCallController(io, () => thread, { speak: true, mode: "queue", local: true });
  const emit = (e: CallEvent) => handler(e);
  const speechEvent = (e: SpeechEvent) => listeners.forEach(l => l(e));
  return { c, io, out, listening, thread, state, uploads, emit, speechEvent };
}
type T = ReturnType<typeof setup>;
const sent = (t: T) => vi.mocked(t.thread.sendText).mock.calls;
/** A started call whose reply is playing (audible) with voice barge-in armed. */
async function playing(t: T, armed = true) {
  await t.c.begin();
  if (armed) t.emit({ type: "barge-in", state: "armed", mode: "voice_processing", route: "speaker" });
  t.c.observeThread({ busy: false, messages: [] });
  t.emit({ type: "segment", text: "Hi there." });
  await vi.advanceTimersByTimeAsync(6000);
  expect(sent(t)).toHaveLength(1);
  t.c.observeThread({ busy: true, messages: [user] });
  t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
  await vi.advanceTimersByTimeAsync(0);
  t.speechEvent({ type: "start", utterance: "call-1-1" });
  expect(t.c.getSnapshot().speaking).toBe(true);
  t.listening.length = 0;
}
const trigger = (t: T) => t.emit({ type: "barge-in", state: "triggered", level: 0.3, floor: 0.01, msSinceOnset: 120, pausedMs: 5 });
const bargeSegmentEnd = (t: T) => { t.emit({ type: "state", state: "speech" }); t.emit({ type: "segment-end", bargeIn: true, msSinceVoiced: 700 }); t.emit({ type: "state", state: "listening" }); };
const logged = (event: string) => vi.mocked(console.info).mock.calls.map(c => String(c[0])).filter(l => l.startsWith(`${event} `)).map(l => JSON.parse(l.slice(event.length + 1)));

describe("voice barge-in", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("armed: the mic is not paused at reply start; the delayed resume at the end is the native reply-over signal", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "barge-in", state: "armed", mode: "voice_processing" });
    expect(t.c.getSnapshot().bargeInArmed).toBe(true);
    expect(logged("voice_barge_in_armed")).toEqual([{ mode: "voice_processing", route: null }]);
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "Hi there." });
    await vi.advanceTimersByTimeAsync(6000);
    t.c.observeThread({ busy: true, messages: [user] });
    t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
    await vi.advanceTimersByTimeAsync(10);
    t.speechEvent({ type: "start", utterance: "call-1-1" });
    expect(t.listening).toEqual([]);
    t.speechEvent({ type: "end", utterance: "call-1-1", interrupted: false });
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.c.getSnapshot().speaking).toBe(false);
    // Native `resume` (after the usual 250 ms) tells the phone the reply is over; no `pause` was ever sent for this reply.
    expect(t.listening).toEqual([true]);
  });

  it("triggered: marks listening and blocks sends but does not stop or pause the reply in JS", async () => {
    const t = setup();
    await playing(t);
    trigger(t);
    const snap = t.c.getSnapshot();
    expect(snap.bargeInPending).toBe(true);
    expect(snap.speaking).toBe(true);
    expect(t.out.stop).not.toHaveBeenCalled();
    expect(t.io.stopSpeaking).not.toHaveBeenCalled();
    expect(logged("voice_barge_in_triggered")[0]).toMatchObject({ level: 0.3, floor: 0.01, msSinceOnset: 120, pausedMs: 5, speaking: true });
    // A transcript that is already waiting for the turn timer is held while the barge-in is open.
    t.emit({ type: "segment", text: "Earlier words." });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent(t)).toHaveLength(1);
  });

  it("real speech verdict: abandons the reply and sends the text as the next turn", async () => {
    const t = setup();
    await playing(t);
    trigger(t); bargeSegmentEnd(t);
    await vi.advanceTimersByTimeAsync(1000);
    t.emit({ type: "segment", text: TEXT, bargeIn: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.out.stop).toHaveBeenCalled();
    expect(t.io.stopSpeaking).toHaveBeenCalled();
    expect(t.io.bargeInResume).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(t.c.getSnapshot().bargeInPending).toBe(false);
    expect(logged("voice_barge_in_verdict")).toContainEqual({ verdict: "real", chars: TEXT.length });
    expect(logged("voice_barge_in_abandoned")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent(t)).toHaveLength(2);
    expect(sent(t)[1][0]).toContain(TEXT);
    // Verdict timer is gone: nothing resumes later.
    await vi.advanceTimersByTimeAsync(BARGE_IN_VERDICT_MS * 2);
    expect(t.io.bargeInResume).not.toHaveBeenCalled();
    expect(t.listening).toEqual([true]);
  });

  it("real speech while the previous agent turn is still busy still sends (steers)", async () => {
    const t = setup();
    await playing(t);
    t.state.busy = true;
    trigger(t); bargeSegmentEnd(t);
    t.emit({ type: "segment", text: TEXT, bargeIn: true });
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent(t)).toHaveLength(2);
    expect(sent(t)[1][0]).toContain(TEXT);
  });

  it("real speech with a pending attachment upload: the existing flush hold applies", async () => {
    const t = setup();
    await playing(t);
    t.c.attachFiles([file]);
    trigger(t); bargeSegmentEnd(t);
    t.emit({ type: "segment", text: TEXT, bargeIn: true });
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent(t)).toHaveLength(1);
    t.uploads[0].resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect(sent(t)).toHaveLength(2);
    expect(sent(t)[1][1]).toHaveLength(1);
  });

  it("false alarm: resumes the same reply, sends nothing, reply state untouched", async () => {
    const t = setup();
    await playing(t);
    trigger(t); bargeSegmentEnd(t);
    t.emit({ type: "segment-dropped", bargeIn: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.io.bargeInResume).toHaveBeenCalledExactlyOnceWith("false_alarm");
    expect(t.out.stop).not.toHaveBeenCalled();
    expect(t.io.stopSpeaking).not.toHaveBeenCalled();
    const snap = t.c.getSnapshot();
    expect(snap.speaking).toBe(true);
    expect(snap.bargeInPending).toBe(false);
    expect(logged("voice_barge_in_verdict")).toContainEqual({ verdict: "false_alarm" });
    expect(logged("voice_barge_in_false_alarm")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent(t)).toHaveLength(1);
    expect(snap.speaking).toBe(true);
    // The reply then finishes normally, still without touching the mic.
    t.speechEvent({ type: "end", utterance: "call-1-1", interrupted: false });
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(t.listening).toEqual([]);
  });

  it("false alarm whose resume fails is loud and stops the reply so the call never sits paused", async () => {
    const t = setup({ resumeFails: true });
    await playing(t);
    trigger(t); bargeSegmentEnd(t);
    t.emit({ type: "segment-dropped", bargeIn: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(t.c.getSnapshot().error).toContain("Could not resume the reply");
    expect(logged("voice_barge_in_resume_failed")).toHaveLength(1);
    expect(t.io.stopSpeaking).toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("verdict timeout: resumes 4 s after the barge-in recording ended", async () => {
    const t = setup();
    await playing(t);
    trigger(t); bargeSegmentEnd(t);
    await vi.advanceTimersByTimeAsync(BARGE_IN_VERDICT_MS - 100);
    expect(t.io.bargeInResume).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().bargeInPending).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(t.io.bargeInResume).toHaveBeenCalledExactlyOnceWith("verdict_timeout");
    expect(t.c.getSnapshot().bargeInPending).toBe(false);
    expect(t.c.getSnapshot().speaking).toBe(true);
    expect(logged("voice_barge_in_verdict")).toContainEqual(expect.objectContaining({ verdict: "timeout" }));
  });

  it("no segment-end within 15 s: resumes", async () => {
    const t = setup();
    await playing(t);
    trigger(t);
    await vi.advanceTimersByTimeAsync(BARGE_IN_NO_SEGMENT_MS + 100);
    expect(t.io.bargeInResume).toHaveBeenCalledExactlyOnceWith("no_segment_end");
    expect(t.c.getSnapshot().bargeInPending).toBe(false);
  });

  it("a barge-in segment with no pending state is a normal segment", async () => {
    const t = setup();
    await playing(t);
    t.emit({ type: "segment-end", bargeIn: true });
    t.emit({ type: "segment", text: TEXT, bargeIn: true });
    await vi.advanceTimersByTimeAsync(6000);
    expect(t.io.bargeInResume).not.toHaveBeenCalled();
    expect(sent(t)).toHaveLength(2);
  });

  it("triggered while not speaking / muted / Just listen asks native to resume with the reason", async () => {
    const t = setup();
    await t.c.begin();
    trigger(t);
    expect(t.io.bargeInResume).toHaveBeenLastCalledWith("not_speaking");
    expect(t.c.getSnapshot().bargeInPending).toBe(false);
    const m = setup();
    await playing(m);
    m.c.toggleMute();
    vi.mocked(m.io.bargeInResume!).mockClear();
    trigger(m);
    expect(m.io.bargeInResume).toHaveBeenLastCalledWith("muted");
  });

  it("Just listen: a pending barge-in is cleared (native player stopped); later triggers resume; transcripts are buffered, not sent", async () => {
    const t = setup();
    await playing(t);
    trigger(t);
    t.c.setListenOnly(true, "test");
    expect(t.c.getSnapshot().bargeInPending).toBe(false);
    expect(t.io.stopSpeaking).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    t.emit({ type: "segment-end", bargeIn: true });
    t.emit({ type: "segment", text: TEXT, bargeIn: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent(t)).toHaveLength(1);
    expect(t.c.getSnapshot().listenWords).toBeGreaterThan(0);
    t.emit({ type: "barge-in", state: "triggered" });
    expect(t.io.bargeInResume).toHaveBeenLastCalledWith("not_speaking");
  });

  it("tap to interrupt still works while armed, and while pending it clears the barge-in and stops the native player", async () => {
    const a = setup();
    await playing(a);
    a.c.stopSpeaking();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.out.stop).toHaveBeenCalled();
    expect(a.c.getSnapshot().speaking).toBe(false);
    expect(a.listening).toEqual([true]);

    const b = setup();
    await playing(b);
    trigger(b);
    b.c.stopSpeaking();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.c.getSnapshot().bargeInPending).toBe(false);
    expect(b.c.getSnapshot().speaking).toBe(false);
    expect(b.io.stopSpeaking).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(BARGE_IN_NO_SEGMENT_MS * 2);
    expect(b.io.bargeInResume).not.toHaveBeenCalled();
  });

  it("mute during a pending barge-in resumes the reply natively", async () => {
    const t = setup();
    await playing(t);
    trigger(t);
    t.c.toggleMute();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.io.bargeInResume).toHaveBeenCalledExactlyOnceWith("muted");
    expect(t.c.getSnapshot().bargeInPending).toBe(false);
    expect(t.c.getSnapshot().muted).toBe(true);
  });

  it("the native resumed/abandoned echoes clear a pending barge-in (verdict timers cancelled)", async () => {
    const t = setup();
    await playing(t);
    trigger(t); bargeSegmentEnd(t);
    t.emit({ type: "barge-in", state: "resumed", reason: "native_verdict_timeout" });
    expect(t.c.getSnapshot().bargeInPending).toBe(false);
    expect(logged("voice_barge_in_resumed").some(l => l.source === "native" && l.reason === "native_verdict_timeout")).toBe(true);
    await vi.advanceTimersByTimeAsync(BARGE_IN_VERDICT_MS * 2);
    expect(t.io.bargeInResume).not.toHaveBeenCalled();
  });

  it("the watchdog does not call a barge-in-paused reply stuck", async () => {
    const t = setup();
    await playing(t);
    trigger(t);
    await vi.advanceTimersByTimeAsync(BARGE_IN_NO_SEGMENT_MS - 1000);
    expect(logged("voice_playback_stuck")).toEqual([]);
    expect(t.c.getSnapshot().speaking).toBe(true);
  });

  it("unavailable: logs by name, shows the notice once, and the mic is paused for the reply as before", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "barge-in", state: "unavailable", reason: "bluetooth_hfp", route: "bluetooth" });
    expect(logged("voice_barge_in_unavailable")).toEqual([{ reason: "bluetooth_hfp", route: "bluetooth" }]);
    expect(t.c.getSnapshot().bargeInArmed).toBe(false);
    expect(t.c.getSnapshot().notice).toBe("Voice interrupt is off on this audio route. Tap to interrupt.");
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.c.getSnapshot().notice).toBeNull();
    t.emit({ type: "barge-in", state: "unavailable", reason: "bluetooth_hfp" });
    expect(t.c.getSnapshot().notice).toBeNull();
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "Hi there." });
    await vi.advanceTimersByTimeAsync(6000);
    t.c.observeThread({ busy: true, messages: [user] });
    t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
    await vi.advanceTimersByTimeAsync(10);
    expect(t.listening).toContain(false);
    t.speechEvent({ type: "start", utterance: "call-1-1" });
    t.speechEvent({ type: "end", utterance: "call-1-1", interrupted: false });
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.listening.at(-1)).toBe(true);
  });

  it("ending the call clears armed and pending", async () => {
    const t = setup();
    await playing(t);
    trigger(t);
    await t.c.end("user");
    expect(t.c.getSnapshot().bargeInArmed).toBe(false);
    expect(t.c.getSnapshot().bargeInPending).toBe(false);
  });
});
