/**
 * Spoken Just listen commands ("Freddy, just listen" / "okay, now you can go") through the same controller, phone path (duplex).
 * Originally: "Just listen" on the phone companion (`duplex: true`, spoken replies via a local/satellite engine).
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

const ENTER = "Freddy, just listen.";
const GO = "Okay, now you can go.";

describe("Just listen voice commands (phone path, duplex)", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
  afterEach(() => vi.useRealTimers());

  const start = async (t: T) => { await t.c.begin(); t.emit({ type: "state", state: "listening" }); };

  it("enter by voice: snapshot.listenOnly is on (button synced), TTS stops at once, command words never buffered", async () => {
    const t = setup();
    await start(t);
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "a normal question" });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS);
    const question = t.user("a normal question" + VOICE_CALL_SUFFIX);
    t.c.observeThread({ busy: true, messages: [question, t.assistant("<spoken>First sentence is long enough to speak. </spoken>")] });
    await vi.advanceTimersByTimeAsync(10);
    t.emit({ type: "tts-start", utterance: "call-1-1" });
    expect(t.c.getSnapshot().speaking).toBe(true);
    const sentBefore = t.sent().length;
    t.emit({ type: "segment", text: ENTER });
    await vi.advanceTimersByTimeAsync(10);
    expect(t.local.stop).toHaveBeenCalled();
    const s = t.c.getSnapshot();
    expect(s.speaking).toBe(false);
    expect(s.listenOnly).toBe(true);
    expect(s.listenWords).toBe(0);
    expect(t.sent()).toHaveLength(sentBefore);
  });

  it("speech across pauses is buffered, nothing sent, no reply; voice resume sends ONE message without either command", async () => {
    const t = setup();
    await start(t);
    await t.phrase(ENTER);
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    await t.phrase("first phrase about the board deck");
    await vi.advanceTimersByTimeAsync(10_000);
    await t.phrase("second phrase on the numbers");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    expect(t.local.speak).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().listenPreview).toBe("first phrase about the board deck second phrase on the numbers");
    await t.phrase(GO);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.sent()).toHaveLength(1);
    const [m] = t.sent();
    expect(m).toContain("first phrase about the board deck second phrase on the numbers");
    expect(m.toLowerCase()).not.toContain("just listen");
    expect(m.toLowerCase()).not.toContain("you can go");
    expect(t.c.getSnapshot().listenOnly).toBe(false);
  });

  it("resume while a segment is still being transcribed waits for it and still sends once", async () => {
    const t = setup();
    await start(t);
    await t.phrase(ENTER);
    await t.phrase("note one");
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(1500);
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "transcribing" });
    t.emit({ type: "segment", text: GO }); // the resume lands while the next segment is still in the pipeline? it is the in-flight one itself
    await vi.advanceTimersByTimeAsync(0);
    // a later segment is still transcribing: the send waits
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(500);
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "transcribing" });
    expect(t.sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(900);
    t.emit({ type: "segment", text: "late tail of the dictation" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("note one");
    expect(t.sent()[0]).toContain("late tail of the dictation");
  });

  it("enter by voice then Send by button sends once", async () => {
    const t = setup();
    await start(t);
    await t.phrase(ENTER);
    await t.phrase("dictated while listening");
    t.c.toggleListenOnly("companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("dictated while listening");
    expect(t.sent()[0].toLowerCase()).not.toContain("just listen");
  });

  it("enter by button then resume by voice sends once", async () => {
    const t = setup();
    await start(t);
    t.c.toggleListenOnly("companion");
    await t.phrase("button-started note");
    await t.phrase("Freddy, go ahead.");
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("button-started note");
    expect(t.sent()[0].toLowerCase()).not.toContain("go ahead");
  });

  it("a duplicated resume transcript is dropped, not sent as a turn", async () => {
    const t = setup();
    await start(t);
    await t.phrase(ENTER);
    await t.phrase("the content");
    await t.phrase("Freddy, go ahead.");
    await vi.advanceTimersByTimeAsync(1000);
    t.emit({ type: "segment", text: "Freddy, go ahead." }); // same final transcript delivered again
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("the content");
    expect(t.sent()[0].toLowerCase()).not.toContain("go ahead");
  });

  it("the same enter transcript delivered twice does not buffer the command or toggle back", async () => {
    const t = setup();
    await start(t);
    t.emit({ type: "segment", text: ENTER });
    t.emit({ type: "segment", text: ENTER });
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    expect(t.c.getSnapshot().listenWords).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
  });

  it("enter again later while listening is a no-op that buffers only the real speech", async () => {
    const t = setup();
    await start(t);
    t.emit({ type: "segment", text: ENTER });
    await vi.advanceTimersByTimeAsync(10_000);
    t.emit({ type: "segment", text: "Freddy, just listen. More notes" });
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    expect(t.c.getSnapshot().listenPreview).toBe("More notes");
  });

  it("text before and after the command in one segment is kept", async () => {
    const t = setup();
    await start(t);
    t.emit({ type: "segment", text: "Remember the budget. Freddy, just listen" });
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    t.emit({ type: "segment", text: "Okay, now you can go. And send it to Sam" });
    expect(t.c.getSnapshot().listenOnly).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("Remember the budget.");
    expect(t.sent()[0]).toContain("And send it to Sam");
    expect(t.sent()[0].toLowerCase()).not.toContain("just listen");
    expect(t.sent()[0].toLowerCase()).not.toContain("you can go");
    expect(order(t.sent()[0], ["Remember the budget.", "And send it to Sam"])[1]).toBeGreaterThan(0);
  });

  it("speech already waiting for the pause timer joins the buffer, before text after it", async () => {
    const t = setup();
    await start(t);
    t.emit({ type: "segment", text: "first thing, and" });
    t.emit({ type: "segment", text: "then the second thing. Freddy just listen" });
    expect(t.c.getSnapshot().listenPreview).toBe("first thing, and then the second thing.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
  });

  it("a command split across two segments is merged; the lone wake word is not sent", async () => {
    const t = setup();
    await start(t);
    t.emit({ type: "segment", text: "Freddy," });
    await vi.advanceTimersByTimeAsync(800);
    t.emit({ type: "segment", text: "just listen" });
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    expect(t.c.getSnapshot().listenWords).toBe(0);
  });

  it("a lone wake word with no follow-up is processed as normal speech after the hold", async () => {
    const t = setup();
    await start(t);
    t.emit({ type: "segment", text: "Freddy." });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain("Freddy.");
  });

  it("quoted phrases and bare phrases do not toggle; normal speech is unaffected", async () => {
    const t = setup();
    await start(t);
    t.emit({ type: "segment", text: 'He said "Freddy, just listen" to me.' });
    expect(t.c.getSnapshot().listenOnly).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    t.emit({ type: "segment", text: "I need you to just listen carefully." });
    expect(t.c.getSnapshot().listenOnly).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(t.sent()).toHaveLength(2);
    expect(t.sent()[0]).toContain('He said "Freddy, just listen" to me.');
    expect(t.sent()[1]).toContain("just listen carefully");
  });

  it("go ahead without the wake word while listening is just buffered", async () => {
    const t = setup();
    await start(t);
    t.c.setListenOnly(true, "companion");
    t.emit({ type: "segment", text: "go ahead and book it" });
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    expect(t.c.getSnapshot().listenPreview).toBe("go ahead and book it");
  });

  it("hangup while voice-entered listening keeps the notes (handed to the composer), sends nothing, and the next call starts clean", async () => {
    const t = setup();
    const draft: string[] = [];
    t.c.listenNotesSink = text => { draft.push(text); };
    await start(t);
    await t.phrase(ENTER);
    await t.phrase("do not lose this");
    await t.c.end();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    expect(draft).toEqual(["do not lose this"]);
    expect(t.c.hasListenSession()).toBe(false);
    expect(t.c.getSnapshot().listenOnly).toBe(false);
    await start(t);
    expect(t.c.getSnapshot().listenOnly).toBe(false);
    // fresh guard: the same command works again immediately, with no leftovers from the old call
    t.emit({ type: "segment", text: ENTER });
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    expect(t.c.getSnapshot().listenWords).toBe(0);
  });

  it("resume after the controller was recreated (restored session) sends once with the earlier notes", async () => {
    const key = "voice-cmd-restore";
    let handler: (e: CallEvent) => void = () => {};
    const build = () => {
      const io: CallIo = {
        duplex: true, start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
        speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: vi.fn(async h => { handler = h; return () => {}; }),
      };
      const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
      const c = new VoiceCallController(io, () => thread, { speak: false, mode: "queue" }, SEND_DELAY_MS, () => undefined, key);
      return { c, thread };
    };
    const a = build();
    await a.c.begin();
    handler({ type: "segment", text: ENTER });
    handler({ type: "segment", text: "notes from before the drop" });
    await a.c.end("connection"); // a non-user end keeps the session
    const b = build();
    await b.c.begin();
    expect(b.c.getSnapshot().listenOnly).toBe(true);
    handler({ type: "segment", text: "and more after" });
    handler({ type: "segment", text: "Freddy, go ahead." });
    await vi.advanceTimersByTimeAsync(2000);
    const sent = (b.thread.sendText as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0]));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("notes from before the drop and more after");
    expect((a.thread.sendText as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});
