/**
 * Provisional speech onsets on a desktop duplex call (mic open during playback).
 * Many native `speech-start` events are noise: the segment is later rejected (`notice skipped`, not voice / quiet / empty) or never reported.
 * An onset must not permanently drop the awaited reply or the reply that was playing; only real user text (a `segment` with text) supersedes.
 * Rejected-segment signals on the desktop path (tauriCallIo): `voice-call://skipped` -> `notice kind:"skipped"`, then engine state -> listening.
 * The phone path sends `segment-dropped`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_AFTER_SPEECH_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import type { LocalVoiceStatus } from "./localVoice";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const ready: LocalVoiceStatus = { enabled: true, setup: "ready", setupStep: null, setupError: null, voice: { id: "v", name: "Ada", attribution: "A" }, voices: [], engine: "stopped", engineError: null };
const S1 = "First sentence is spoken now.";
const S2 = "Second sentence follows right after.";
const S3 = "Third block arrives much later.";
const BLOCK1 = `<spoken>${S1} ${S2}</spoken>`;
const BLOCK2 = `<spoken>${S3}</spoken>`;
const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
const assistant = (text: string) => ({ id: "a1", role: "assistant", text });

function setup(opts: { duplex?: boolean; slowStop?: boolean } = {}) {
  const spoken: { utterance: string; seq: number; text: string }[] = [];
  let handler: (e: CallEvent) => void = () => {};
  let releaseStop: () => void = () => {};
  const local = {
    status: vi.fn(async () => ready),
    warm: vi.fn(async () => {}),
    speak: vi.fn(async (s: { utterance: string; seq: number; text: string }) => { spoken.push({ utterance: s.utterance, seq: s.seq, text: s.text }); }),
    finish: vi.fn(async () => {}),
    stop: vi.fn(() => opts.slowStop ? new Promise<void>(r => { releaseStop = r; }) : Promise.resolve()),
    release: vi.fn(async () => {}),
  };
  const io: CallIo = {
    duplex: opts.duplex ?? true, start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    local,
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: true, mode: "queue", local: true });
  return { c, io, local, thread, spoken, emit: (e: CallEvent) => handler(e), releaseStop: () => releaseStop() };
}
type T = ReturnType<typeof setup>;
const texts = (t: T) => t.spoken.map(s => s.text);
const logged = (event: string) => vi.mocked(console.info).mock.calls.map(c => String(c[0])).filter(l => l.startsWith(`${event} `)).map(l => JSON.parse(l.slice(event.length + 1)) as Record<string, unknown>);

/** The user asks something and the reply is awaited (message sent, thread busy, nothing spoken yet). */
async function awaitReply(t: T) {
  await t.c.begin();
  t.c.observeThread({ busy: false, messages: [] });
  t.emit({ type: "segment", text: "Summarize the launch plan." });
  t.emit({ type: "state", state: "listening" });
  await vi.advanceTimersByTimeAsync(SEND_AFTER_SPEECH_MS);
  expect(t.thread.sendText).toHaveBeenCalledOnce();
  t.c.observeThread({ busy: true, messages: [user] });
}
/** Reply text arrives and starts playing; leaves the first chunk playing. */
async function startReply(t: T, text = BLOCK1, busy = true) {
  t.c.observeThread({ busy, messages: [user, assistant(text)] });
  await vi.advanceTimersByTimeAsync(0);
}
const onset = (t: T) => { t.emit({ type: "speech-start" }); t.emit({ type: "state", state: "speech" }); };
/** Desktop engine timeline of a rejected segment: transcribing, then `voice-call://skipped`, then listening. */
const rejected = async (t: T, reason = "not_voice") => {
  t.emit({ type: "state", state: "transcribing" });
  t.emit({ type: "notice", kind: "skipped", reason });
  t.emit({ type: "state", state: "listening" });
  await vi.advanceTimersByTimeAsync(2000);
};
/** Real speech: onset, transcript with text. */
const real = async (t: T, text = "Stop, do something else.") => {
  t.emit({ type: "state", state: "transcribing" });
  t.emit({ type: "segment", text });
  t.emit({ type: "state", state: "listening" });
  await vi.advanceTimersByTimeAsync(0);
};

describe("false speech onsets on a desktop duplex call", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("A: a noise onset 0.85 s into chunk 0 stops once, then the interrupted sentence is re-spoken from its start, the rest, and the later block", async () => {
    const t = setup();
    await awaitReply(t);
    await startReply(t);
    expect(texts(t)).toEqual([S1, S2]);
    await vi.advanceTimersByTimeAsync(850);
    onset(t);
    expect(t.local.stop).toHaveBeenCalledTimes(1); // prompt: same tick as the event
    await vi.advanceTimersByTimeAsync(300);
    expect(texts(t)).toEqual([S1, S2]); // still provisional: nothing re-spoken yet
    await rejected(t);
    expect(texts(t)).toEqual([S1, S2, S1, S2]);
    expect(new Set(t.spoken.slice(2).map(s => s.utterance)).size).toBe(1);
    expect(t.spoken[2].utterance).not.toBe(t.spoken[0].utterance);
    t.emit({ type: "tts-start", utterance: t.spoken[2].utterance });
    expect(t.spoken.slice(2).map(s => s.seq)).toEqual([0, 1]);
    expect(logged("voice_false_interruption_resumed")).toEqual([expect.objectContaining({ utterance: t.spoken[0].utterance, chunk: 0 })]);
    // 15 s later the second <spoken> block arrives: it is spoken too.
    await vi.advanceTimersByTimeAsync(15_000);
    t.c.observeThread({ busy: false, messages: [user, assistant(`${BLOCK1}\n\nrunning tools\n\n${BLOCK2}`)] });
    await vi.advanceTimersByTimeAsync(0);
    expect(texts(t)).toEqual([S1, S2, S1, S2, S3]);
    expect(t.local.stop).toHaveBeenCalledTimes(1);
  });

  it("A (block still streaming): the text that arrives during the provisional window and after the resume is spoken, nothing twice", async () => {
    const t = setup();
    await awaitReply(t);
    await startReply(t, `<spoken>${S1} ${S2} Third piece comes while`);
    expect(texts(t)[0]).toBe(S1);
    onset(t);
    expect(t.local.stop).toHaveBeenCalledTimes(1);
    // The stream keeps growing while the onset is unresolved.
    t.c.observeThread({ busy: true, messages: [user, assistant(`<spoken>${S1} ${S2} Third piece comes while you wait. Fourth piece ends it.</spoken>`)] });
    await rejected(t);
    const after = texts(t);
    expect(after.filter(x => x === S1)).toHaveLength(2);
    expect(after.filter(x => x === S2)).toHaveLength(2);
    expect(after.some(x => x.startsWith("Fourth"))).toBe(true);
    expect(after.filter(x => x.startsWith("Fourth"))).toHaveLength(1);
  });

  it("B: send, awaiting, noise onset, empty result, then the reply text arrives: it IS spoken", async () => {
    const t = setup();
    await awaitReply(t);
    onset(t);
    await rejected(t);
    expect(logged("voice_false_onset_recovered")).toHaveLength(1);
    await startReply(t);
    expect(texts(t)).toEqual([S1, S2]);
  });

  it("B: the reply text that arrived during the provisional window is spoken when the onset resolves empty", async () => {
    const t = setup();
    await awaitReply(t);
    onset(t);
    await startReply(t);
    expect(texts(t)).toEqual([]);
    await rejected(t);
    expect(texts(t)).toEqual([S1, S2]);
    expect(logged("voice_false_onset_recovered")[0]).toMatchObject({ restoredAwaited: true });
  });

  it("B: a segment-dropped (phone signal) also resolves the onset", async () => {
    const t = setup();
    await awaitReply(t);
    onset(t);
    t.emit({ type: "segment-end" }); t.emit({ type: "state", state: "listening" });
    t.emit({ type: "segment-dropped" });
    await vi.advanceTimersByTimeAsync(2000);
    await startReply(t);
    expect(texts(t)).toEqual([S1, S2]);
  });

  it("B: an onset with no segment at all (engine goes back to listening) resolves after a short settle", async () => {
    const t = setup();
    await awaitReply(t);
    onset(t);
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(2000);
    await startReply(t);
    expect(texts(t)).toEqual([S1, S2]);
  });

  it("genuine interruption while speaking: stop in the same tick, reply not resumed, the user text is sent", async () => {
    const t = setup();
    await awaitReply(t);
    await startReply(t);
    await vi.advanceTimersByTimeAsync(850);
    onset(t);
    expect(t.local.stop).toHaveBeenCalledTimes(1);
    await real(t, "Stop, do something else.");
    await vi.advanceTimersByTimeAsync(SEND_AFTER_SPEECH_MS);
    expect(t.local.stop).toHaveBeenCalledTimes(1);
    expect(texts(t)).toEqual([S1, S2]);
    expect(t.thread.sendText).toHaveBeenCalledTimes(2);
    expect(vi.mocked(t.thread.sendText).mock.calls[1][0]).toBe("Stop, do something else." + VOICE_CALL_SUFFIX);
    expect(logged("voice_false_interruption_resumed")).toHaveLength(0);
    // The old reply's later block is not spoken.
    t.c.observeThread({ busy: false, messages: [user, assistant(`${BLOCK1} ${BLOCK2}`)] });
    await vi.advanceTimersByTimeAsync(0);
    expect(texts(t)).toEqual([S1, S2]);
  });

  it("genuine speech while the reply is awaited supersedes it as before", async () => {
    const t = setup();
    await awaitReply(t);
    onset(t);
    await real(t);
    await startReply(t);
    expect(texts(t)).toEqual([]);
    expect(logged("voice_reply_superseded")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SEND_AFTER_SPEECH_MS);
    expect(t.thread.sendText).toHaveBeenCalledTimes(2);
  });

  it("resume bound: the third false onset on the same reply gives up loudly and shows a notice", async () => {
    const t = setup();
    await awaitReply(t);
    await startReply(t);
    for (let i = 0; i < 2; i++) { onset(t); await rejected(t); expect(texts(t)).toHaveLength(2 + 2 * (i + 1)); }
    expect(logged("voice_false_interruption_resumed")).toHaveLength(2);
    onset(t);
    await rejected(t);
    expect(texts(t)).toHaveLength(6);
    expect(logged("voice_false_interruption_gave_up")).toHaveLength(1);
    expect(vi.mocked(console.error).mock.calls.some(c => String(c[0]).includes("voice_false_interruption_gave_up"))).toBe(true);
    expect(t.c.getSnapshot().notice).toBe("Reply was interrupted by background noise");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(texts(t)).toHaveLength(6);
  });

  it("a false onset followed by real speech in a later segment supersedes", async () => {
    const t = setup();
    await awaitReply(t);
    await startReply(t);
    onset(t); await rejected(t);
    expect(texts(t)).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(500);
    onset(t);
    expect(t.local.stop).toHaveBeenCalledTimes(2);
    await real(t, "Actually wait.");
    await vi.advanceTimersByTimeAsync(2000);
    expect(texts(t)).toHaveLength(4);
  });

  it("a second onset inside the provisional window stays provisional; real text in the second segment wins", async () => {
    const t = setup();
    await awaitReply(t);
    await startReply(t);
    onset(t);
    t.emit({ type: "state", state: "transcribing" });
    onset(t);
    t.emit({ type: "notice", kind: "skipped", reason: "quiet" });
    await real(t, "Hold on.");
    await vi.advanceTimersByTimeAsync(2000);
    expect(texts(t)).toEqual([S1, S2]);
    expect(t.local.stop.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("an onset that stopped playback is logged as interrupted even when the engine's own end event wins the race", async () => {
    const t = setup({ slowStop: true });
    await awaitReply(t);
    await startReply(t);
    onset(t);
    t.emit({ type: "tts-end" });
    await vi.advanceTimersByTimeAsync(0);
    t.releaseStop();
    await vi.advanceTimersByTimeAsync(0);
    const finished = logged("voice_playback_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ reason: "interrupted" });
  });

  it("half-duplex: an onset still drops the awaited reply for good", async () => {
    const t = setup({ duplex: false });
    await awaitReply(t);
    onset(t);
    await rejected(t);
    await startReply(t);
    expect(texts(t)).toEqual([]);
    expect(logged("voice_false_onset_recovered")).toHaveLength(0);
  });

  it("Just listen: an onset changes nothing (nothing is awaited, nothing is spoken or restored)", async () => {
    const t = setup();
    await awaitReply(t);
    t.c.setListenOnly(true);
    onset(t);
    await rejected(t);
    await startReply(t);
    expect(texts(t)).toEqual([]);
    expect(logged("voice_false_onset_recovered")).toHaveLength(0);
    expect(logged("voice_false_interruption_resumed")).toHaveLength(0);
  });
});
