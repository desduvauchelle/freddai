/**
 * "Just listen" on the phone companion (`duplex: true`, spoken replies via a local/satellite engine).
 * While the mode is on nothing is auto-submitted, no reply starts, no TTS is spoken. Send (the same ear button) sends ONE message
 * with every phrase once the last speech has landed (speech in progress or a transcription in flight is waited for, bounded).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_AFTER_UNFINISHED_MS, SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { LocalVoiceStatus } from "./localVoice";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const ready: LocalVoiceStatus = { enabled: true, setup: "ready", setupStep: null, setupError: null, voice: { id: "v", name: "Mac voice", attribution: "" }, voices: [], engine: "ready", engineError: null };

function setup() {
  let handler: (e: CallEvent) => void = () => {};
  const local = {
    status: vi.fn(async () => ready),
    warm: vi.fn(async () => {}),
    speak: vi.fn(async (_s: { utterance: string; seq: number; text: string }) => {}),
    finish: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
  };
  const io: CallIo = {
    duplex: true,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    local,
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  // speak: true + local: true is what a phone call has when "Speak replies" is on.
  const c = new VoiceCallController(io, () => thread, { speak: true, mode: "queue", local: true });
  const emit = (e: CallEvent) => handler(e);
  /** One spoken phrase the way the phone reports it: onset, speech, the shell cuts the segment, the Mac transcribes, the text lands, mic listening again. */
  const phrase = async (text: string, speechMs = 1500, transcribeMs = 800) => {
    emit({ type: "speech-start" });
    emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(speechMs);
    emit({ type: "segment-end" });
    emit({ type: "state", state: "transcribing" });
    await vi.advanceTimersByTimeAsync(transcribeMs);
    emit({ type: "segment", text });
    emit({ type: "state", state: "listening" });
  };
  const sent = () => (thread.sendText as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0]));
  const user = (text: string) => ({ id: "u1", role: "user", text });
  const assistant = (text: string) => ({ id: "a1", role: "assistant", text });
  return { c, io, local, thread, emit, phrase, sent, user, assistant };
}
type T = ReturnType<typeof setup>;
const order = (text: string, parts: string[]) => parts.map(p => text.indexOf(p));

describe("Just listen reproduction (phone path, duplex)", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
  afterEach(() => vi.useRealTimers());

  it("(i) three phrases, pauses and separate finalizations: nothing sent, no reply, no TTS; Send gives exactly one message in order", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("first phrase about the board deck");
    await vi.advanceTimersByTimeAsync(10_000); // long pause, far past SEND_DELAY_MS and the 3 s continuation grace
    await t.phrase("second phrase on the numbers");
    await vi.advanceTimersByTimeAsync(10_000);
    await t.phrase("third phrase to wrap up");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    expect(t.local.speak).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(t.c.getSnapshot().listenWords).toBe(16);

    t.c.setListenOnly(false, "companion"); // "Send"
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    const [a, b, c] = order(t.sent()[0], ["first phrase", "second phrase", "third phrase"]);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
  });

  it("(ii) toggle ON while a segment is being transcribed: that text lands in the draft, not in a message", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    // The user already spoke; the shell cut the segment and the Mac is transcribing when the button is tapped (as at 13:39:12-13:39:24 in the log).
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(1500);
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "transcribing" });
    t.c.setListenOnly(true, "companion");
    await vi.advanceTimersByTimeAsync(900);
    t.emit({ type: "segment", text: "said just before the tap" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    expect(t.c.getSnapshot().listenPreview).toBe("said just before the tap");
    t.c.setListenOnly(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("said just before the tap");
  });

  it("(iii) toggle ON while the auto-submit timer is armed (normal and continuation-grace): the timer does not submit", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "segment", text: "armed and finished." });
    t.emit({ type: "segment", text: "armed and unfinished, I want to" }); // soundsUnfinished -> 3 s grace
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS - 100);
    t.c.setListenOnly(true, "companion");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sent()).toEqual([]);
    t.emit({ type: "state", state: "listening" }); // the engine returning to listening re-arms the timer only when pendingParts is non-empty
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sent()).toEqual([]);
    t.c.setListenOnly(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("armed and finished. armed and unfinished, I want to");
  });

  it("(iv-a) toggle ON while the reply is still generating (nothing spoken yet): the reply is never spoken", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "a normal question" });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS); // no terminal punctuation: 5.5 s (was SEND_DELAY_MS)
    expect(t.sent()).toHaveLength(1);
    const question = t.user("a normal question" + VOICE_CALL_SUFFIX);
    t.c.observeThread({ busy: true, messages: [question] }); // generating, no assistant text yet
    t.c.setListenOnly(true, "companion");
    t.c.observeThread({ busy: true, messages: [question, t.assistant("<spoken>Here is the answer. And more.</spoken>")] });
    t.c.observeThread({ busy: false, messages: [question, t.assistant("<spoken>Here is the answer. And more.</spoken>")] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.local.speak).not.toHaveBeenCalled();
    // Documents today's behaviour: the already-running turn is NOT stopped, it just finishes silently in the thread.
    expect(t.thread.stopTurn).not.toHaveBeenCalled();
  });

  it("(iv-b) toggle ON while TTS is already playing: playback is stopped and the rest of the reply is never queued", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "a normal question" });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS); // no terminal punctuation: 5.5 s (was SEND_DELAY_MS)
    const question = t.user("a normal question" + VOICE_CALL_SUFFIX);
    t.c.observeThread({ busy: true, messages: [question, t.assistant("<spoken>First sentence is long enough to speak. </spoken>")] });
    await vi.advanceTimersByTimeAsync(10);
    t.emit({ type: "tts-start", utterance: "call-1-1" });
    expect(t.c.getSnapshot().speaking).toBe(true);
    const spokenBefore = t.local.speak.mock.calls.length;
    expect(spokenBefore).toBeGreaterThan(0);

    t.c.setListenOnly(true, "companion");
    await vi.advanceTimersByTimeAsync(10);
    expect(t.local.stop).toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);

    t.c.observeThread({ busy: true, messages: [question, t.assistant("<spoken>First sentence is long enough to speak. Second sentence follows. Third one too.</spoken>")] });
    t.c.observeThread({ busy: false, messages: [question, t.assistant("<spoken>First sentence is long enough to speak. Second sentence follows. Third one too.</spoken>")] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.local.speak.mock.calls.length).toBe(spokenBefore);
  });

  it("(v) the draft survives an audio interruption: engine `paused`, bounded mic recovery, then more speech", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("before the interruption");
    t.emit({ type: "interruption", state: "began", reason: "phone_call" });
    t.emit({ type: "state", state: "paused" });
    await vi.advanceTimersByTimeAsync(3000);
    t.emit({ type: "state", state: "listening" });
    await t.phrase("after the interruption");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    t.c.setListenOnly(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(order(t.sent()[0], ["before the interruption", "after the interruption"]).every((v, i, a) => v >= 0 && (i === 0 || v > a[i - 1]))).toBe(true);
  });

  it("(vi) Send while a sentence is still being spoken waits for it: ONE message containing both, no reply before the flush", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("first thought, complete");
    await vi.advanceTimersByTimeAsync(5000);
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(6000);
    t.c.setListenOnly(false, "companion"); // Send
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().listenSending).toBe(true);
    expect(t.sent()).toEqual([]);
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "transcribing" });
    await vi.advanceTimersByTimeAsync(800);
    expect(t.sent()).toEqual([]);
    t.emit({ type: "segment", text: "second thought, still being said" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toHaveLength(1);
    expect(order(t.sent()[0], ["first thought, complete", "second thought, still being said"])).toEqual([0, expect.any(Number)]);
    expect(t.sent()[0].indexOf("second thought")).toBeGreaterThan(0);
    expect(t.c.getSnapshot().listenOnly).toBe(false);
    expect(t.c.getSnapshot().listenSending).toBe(false);
  });

  it("(vii) speech that starts after the single flush is a normal new turn", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("long dictation part one");
    t.c.setListenOnly(false, "companion"); // Send, engine settled: immediate
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    t.c.observeThread({ busy: true, messages: [t.user("long dictation part one")] });
    await t.phrase("and then the user keeps talking");
    await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS + 50); // no terminal punctuation, counted from the end of voice (was SEND_DELAY_MS + 50)
    expect(t.sent()).toHaveLength(2);
    expect(t.sent()[1]).toContain("and then the user keeps talking");
    expect(t.sent()[0]).not.toContain("keeps talking");
  });

  it("(viii) Send while transcribing (segment arrives 1 s later): one message with it, no auto-submit or reply before the flush", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("settled phrase");
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(1500);
    t.emit({ type: "state", state: "listening" }); // phone: capture re-armed
    t.emit({ type: "segment-end" });
    t.c.setListenOnly(false, "companion"); // Send, transcription in flight
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.sent()).toEqual([]);
    expect(t.local.speak).not.toHaveBeenCalled();
    t.emit({ type: "segment", text: "transcribed after send" });
    await vi.advanceTimersByTimeAsync(400);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("settled phrase transcribed after send");
  });

  it("(ix) Send mid-speech, two more segments before settle: one message, in order", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("alpha one");
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(1000);
    t.c.setListenOnly(false, "companion");
    // second utterance ends and is transcribing, a third starts before it lands
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "segment-end" });
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(500);
    t.emit({ type: "segment", text: "beta two" });
    await vi.advanceTimersByTimeAsync(500);
    expect(t.sent()).toEqual([]);
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "segment-end" });
    await vi.advanceTimersByTimeAsync(500);
    t.emit({ type: "segment", text: "gamma three" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS + 50);
    expect(t.sent()).toHaveLength(1);
    const [a, b, c] = order(t.sent()[0], ["alpha one", "beta two", "gamma three"]);
    expect(a).toBeGreaterThanOrEqual(0); expect(b).toBeGreaterThan(a); expect(c).toBeGreaterThan(b);
  });

  it("(x) safety timeout: speech that never resolves flushes what it has once, and logs voice_listen_send_timeout", async () => {
    const t = setup();
    const logs: string[] = [];
    const spy = vi.spyOn(console, "info").mockImplementation((...a) => { logs.push(a.map(String).join(" ")); });
    const spyLog = vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.map(String).join(" ")); });
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("kept phrase");
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(7000);
    expect(t.sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("kept phrase");
    expect(logs.some(l => l.includes("voice_listen_send_timeout"))).toBe(true);
    spy.mockRestore(); spyLog.mockRestore();
  });

  it("(xi) a second Send tap while sending is a no-op: still one message", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("only phrase");
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    t.c.setListenOnly(false, "companion");
    t.c.toggleListenOnly("companion");
    t.c.setListenOnly(false, "companion");
    expect(t.c.getSnapshot().listenSending).toBe(true);
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "transcribing" });
    t.emit({ type: "segment", text: "tail words" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("only phrase tail words");
  });

  it("(xii) transcription that comes back empty (segment-dropped) settles the Send", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("kept");
    t.emit({ type: "segment-end" });
    t.c.setListenOnly(false, "companion");
    expect(t.sent()).toEqual([]);
    t.emit({ type: "segment-dropped" });
    await vi.advanceTimersByTimeAsync(400);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("kept");
  });

  it("(xiii) ending the call while sending still delivers the buffered text once", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase("kept on hangup");
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    t.c.setListenOnly(false, "companion");
    await t.c.end();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("kept on hangup");
  });

  it("(xiv) three phrases with long pauses and nothing else: zero messages, zero TTS, zero reply until Send", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.observeThread({ busy: false, messages: [] });
    t.c.setListenOnly(true, "companion");
    for (const p of ["one one one", "two two two", "three three three"]) {
      await t.phrase(p);
      await vi.advanceTimersByTimeAsync(20_000);
      t.c.observeThread({ busy: false, messages: [] });
    }
    expect(t.sent()).toEqual([]);
    expect(t.local.speak).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);
    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("one one one two two two three three three");
  });

  it("(xv) entry while a transcription is in flight: its text goes to the buffer, not a message", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(1000);
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "segment-end" });
    t.c.setListenOnly(true, "companion");
    await vi.advanceTimersByTimeAsync(700);
    t.emit({ type: "segment", text: "in flight at entry" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    expect(t.c.getSnapshot().listenPreview).toBe("in flight at entry");
  });
});

export type { T };
