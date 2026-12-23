/**
 * Reproduction: premature end-of-turn in the phone voice call (natural dictation pauses).
 *
 * (Now the regression suite for the fix: the send is timed from the END OF VOICED AUDIO, 3 s after a complete sentence and 5.5 s after text that sounds unfinished.)
 * Timeline model (taken from the iPhone call-endpointer log and the Mac transcribe log of 2026-12-11, not invented):
 *   E          = end of voiced audio (the true end of the user's speech)
 *   E + 1.0 s  = the phone detector's silence timeout fires: `segment-end` + engine back to `listening`
 *   E + 1.0 s + L = the Mac's transcript arrives (`segment`); L = upload + transcription latency
 *                   (iPhone-side `companion_transcribe_path` request: min 0.19 s, median 0.87 s, p90 1.74 s; the 13:45 call turns
 *                    measured 0.25 s and 1.22 s from end_of_turn to the response landing)
 *   then the controller's own turn timer: SEND_DELAY_MS (700) or CONTINUATION_GRACE_MS (3000) when the text "sounds unfinished"
 *   the user resumes speaking at E + pause (the phone's `speech_start`).
 *
 * Mobile config: `duplex: true`, queue mode. Every case asserts the behaviour the user wants (ONE message holding both clauses,
 * a short wait after a finished sentence, manual Send immediate, barge-in stopping playback). Cases that fail today are the repro.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_AFTER_SPEECH_MS, SEND_AFTER_UNFINISHED_MS, SEND_DELAY_MS, VoiceCallController, classifyPending, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const SILENCE_MS = 1000; // CallEndpointer.silenceSeconds / call-endpointer.ts ENDPOINT.silence
const SPEECH_MS = 2000; // length of each spoken clause
const LAST_CLAUSE = "I will explain it all in the next paragraph";

type Sent = { text: string; atMs: number };

function setup(opts: { speak?: boolean } = {}) {
  let handler: (e: CallEvent) => void = () => {};
  const sent: Sent[] = [];
  let base = 0;
  const io: CallIo = {
    duplex: true,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
  };
  const thread: CallThread = {
    isBusy: () => false,
    stopTurn: vi.fn(async () => {}),
    sendText: vi.fn(async (t: string) => { sent.push({ text: t, atMs: Date.now() - base }); }),
  };
  const c = new VoiceCallController(io, () => thread, { speak: opts.speak ?? false, mode: "queue" });
  const emit = (e: CallEvent) => handler(e);
  const start = () => { base = Date.now(); };
  const elapsed = () => Date.now() - base;
  /** Runs timed events on a clock where 0 = `start()`. */
  const run = async (events: [number, () => void][], untilMs: number) => {
    for (const [at, fn] of [...events].sort((a, b) => a[0] - b[0])) {
      const wait = at - elapsed();
      if (wait > 0) await vi.advanceTimersByTimeAsync(wait);
      fn();
    }
    const rest = untilMs - elapsed();
    if (rest > 0) await vi.advanceTimersByTimeAsync(rest);
  };
  /** Events of one spoken clause that starts at `onsetMs` (relative to the clock) and its transcript. Returns the end of voiced audio. */
  const clause = (onsetMs: number, text: string, latencyMs: number) => {
    const voicedEnd = onsetMs + SPEECH_MS;
    const events: [number, () => void][] = [
      [onsetMs, () => { emit({ type: "speech-start" }); emit({ type: "state", state: "speech" }); }],
      // The phone's recording event says how long ago the last voiced audio ended (msSinceVoiced = the detector's silence).
      [voicedEnd + SILENCE_MS, () => { emit({ type: "segment-end", msSinceVoiced: SILENCE_MS }); emit({ type: "state", state: "listening" }); }],
      [voicedEnd + SILENCE_MS + latencyMs, () => { emit({ type: "segment", text }); }],
    ];
    return { voicedEnd, events };
  };
  return { c, io, thread, sent, emit, start, run, clause, elapsed };
}

const measured: string[] = [];
afterAll(() => { if (measured.length) console.info(`naturalPause measurements (ms from true end of speech):\n${measured.join("\n")}`); });

describe("natural dictation pause (phone call, duplex, queue mode)", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
  afterEach(() => vi.useRealTimers());

  // The first clause ends on "because" (a word the continuation rule lists). The user pauses 1.5 / 2.5 / 4 s from the end of
  // voiced audio, then continues. Latency L is the transcription latency distribution from the logs.
  describe.each([250, 900, 1700])("first clause ends on 'because', transcription latency %i ms", latency => {
    it.each([1500, 2500, 4000])("pause of %i ms from end of voiced audio -> ONE message with both clauses", async pause => {
      const t = setup();
      await t.c.begin();
      t.start();
      const a = t.clause(0, "I want to move the meeting because", latency);
      const b = t.clause(a.voicedEnd + pause, LAST_CLAUSE + ".", latency);
      await t.run([...a.events, ...b.events], b.voicedEnd + SILENCE_MS + latency + 6000);
      expect(t.sent.map(s => s.text)).toEqual([`I want to move the meeting because ${LAST_CLAUSE}.`]);
    });
  });

  // What the transcript actually looked like in the failing turn: the model wrote "'cause" (message ended `...address this'cause`),
  // and other thought-continuing endings are not in the continuation word list.
  describe.each(["this 'cause", "so", "that", "which", "of", "in", "a", "because of", "since", "if"])("first clause ends on %j (transcription latency 900 ms)", ending => {
    it.each([2500, 4000])("pause of %i ms from end of voiced audio -> ONE message with both clauses", async pause => {
      const t = setup();
      await t.c.begin();
      t.start();
      const first = `I would like to change the plan ${ending}`;
      const a = t.clause(0, first, 900);
      const b = t.clause(a.voicedEnd + pause, LAST_CLAUSE + ".", 900);
      await t.run([...a.events, ...b.events], b.voicedEnd + SILENCE_MS + 900 + 6000);
      expect(t.sent.map(s => s.text)).toEqual([`${first} ${LAST_CLAUSE}.`]);
    });
  });

  // CHANGED EXPECTATION (was: a 6 s pause after "because" still merged). An unfinished ending now waits 5.5 s from the end of voice, so a thought resumed after
  // 6 s is a second message; a pause of 5 s still merges.
  it("unfinished first clause: resumed after 5 s -> ONE message, resumed after 6 s -> TWO (the first goes out at 5.5 s)", async () => {
    const merged = setup();
    await merged.c.begin(); merged.start();
    const a = merged.clause(0, "I want to move the meeting because", 900);
    const b = merged.clause(a.voicedEnd + 5000, LAST_CLAUSE + ".", 900);
    await merged.run([...a.events, ...b.events], b.voicedEnd + SILENCE_MS + 900 + 6000);
    expect(merged.sent.map(x => x.text)).toEqual([`I want to move the meeting because ${LAST_CLAUSE}.`]);

    const split = setup();
    await split.c.begin(); split.start();
    const c = split.clause(0, "I want to move the meeting because", 900);
    const d = split.clause(c.voicedEnd + 6000, LAST_CLAUSE + ".", 900);
    await split.run([...c.events, ...d.events], d.voicedEnd + SILENCE_MS + 900 + 6000);
    expect(split.sent.map(x => x.text)).toEqual(["I want to move the meeting because", `${LAST_CLAUSE}.`]);
    expect(Math.abs(split.sent[0].atMs - (c.voicedEnd + SEND_AFTER_UNFINISHED_MS))).toBeLessThanOrEqual(100);
  });

  // A complete first sentence: a second sentence after 2 s joins it, after 4 s is its own message (the first one sent at ~3 s).
  it("complete first sentence + second sentence after a 2.0 s pause -> one message; after a 4.0 s pause -> two (first at ~3.0 s)", async () => {
    const one = setup();
    await one.c.begin(); one.start();
    const a = one.clause(0, "Please send the report to Sam.", 900);
    const b = one.clause(a.voicedEnd + 2000, "Then book a room.", 900);
    await one.run([...a.events, ...b.events], b.voicedEnd + SILENCE_MS + 900 + 6000);
    expect(one.sent.map(x => x.text)).toEqual(["Please send the report to Sam. Then book a room."]);

    const two = setup();
    await two.c.begin(); two.start();
    const c = two.clause(0, "Please send the report to Sam.", 900);
    const d = two.clause(c.voicedEnd + 4000, "Then book a room.", 900);
    await two.run([...c.events, ...d.events], d.voicedEnd + SILENCE_MS + 900 + 6000);
    expect(two.sent.map(x => x.text)).toEqual(["Please send the report to Sam.", "Then book a room."]);
    expect(Math.abs(two.sent[0].atMs - (c.voicedEnd + SEND_AFTER_SPEECH_MS))).toBeLessThanOrEqual(100);
  });

  // The delay is measured from the end of voiced audio and does not depend on how long the transcription took.
  describe.each([250, 900, 1700])("transcription latency %i ms", latency => {
    it("complete sentence: end of voice -> send = 3000 ms +/- 100", async () => {
      const t = setup();
      await t.c.begin(); t.start();
      const a = t.clause(0, "Please send the report to Sam.", latency);
      await t.run(a.events, a.voicedEnd + 8000);
      expect(t.sent).toHaveLength(1);
      const delay = t.sent[0].atMs - a.voicedEnd;
      measured.push(`complete sentence, latency ${latency} ms: end of voice -> send = ${delay} ms`);
      expect(Math.abs(delay - SEND_AFTER_SPEECH_MS)).toBeLessThanOrEqual(100);
    });
    it("unfinished ending: end of voice -> send = 5500 ms +/- 100", async () => {
      const t = setup();
      await t.c.begin(); t.start();
      const a = t.clause(0, "I would like to talk about the plan and", latency);
      await t.run(a.events, a.voicedEnd + 9000);
      expect(t.sent).toHaveLength(1);
      const delay = t.sent[0].atMs - a.voicedEnd;
      measured.push(`unfinished ending, latency ${latency} ms: end of voice -> send = ${delay} ms`);
      expect(Math.abs(delay - SEND_AFTER_UNFINISHED_MS)).toBeLessThanOrEqual(100);
    });
  });

  it("a transcript that lands after the target is sent 300 ms later (floor), not at once", async () => {
    const t = setup();
    await t.c.begin(); t.start();
    const a = t.clause(0, "Please send the report to Sam.", 2500); // transcript at E + 3500
    await t.run(a.events, a.voicedEnd + 8000);
    expect(t.sent[0].atMs - (a.voicedEnd + SILENCE_MS + 2500)).toBeGreaterThanOrEqual(300);
    expect(t.sent[0].atMs - (a.voicedEnd + SILENCE_MS + 2500)).toBeLessThanOrEqual(400);
  });

  it("speech resumes 200 ms before the timer would fire -> no send, everything merged", async () => {
    const t = setup();
    await t.c.begin(); t.start();
    const a = t.clause(0, "Please send the report to Sam.", 900);
    const b = t.clause(a.voicedEnd + SEND_AFTER_SPEECH_MS - 200, "And copy Alex.", 900);
    await t.run([...a.events, ...b.events], b.voicedEnd + SILENCE_MS + 900 + 6000);
    expect(t.sent.map(x => x.text)).toEqual(["Please send the report to Sam. And copy Alex."]);
  });

  it("transcription still in flight when the timer would fire -> no send until it lands, then re-armed", async () => {
    const t = setup();
    await t.c.begin(); t.start();
    const a = t.clause(0, "Please send the report to Sam.", 900);
    // The second clause ends 2.9 s after the first one's end of voice; its transcript is very slow (4 s).
    const b = t.clause(a.voicedEnd + 1900, "And copy Alex.", 4000);
    await t.run([...a.events, ...b.events], b.voicedEnd + SILENCE_MS + 4000 - 1);
    expect(t.sent).toHaveLength(0); // the first timer (E1 + 3 s) fell inside the second clause: nothing may go out while it is in flight
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sent).toHaveLength(0); // landed: the 3 s from the end of the second clause already passed, so only the 300 ms floor remains
    await vi.advanceTimersByTimeAsync(SEND_AFTER_SPEECH_MS);
    expect(t.sent.map(x => x.text)).toEqual(["Please send the report to Sam. And copy Alex."]);
    expect(Math.abs(t.sent[0].atMs - (b.voicedEnd + SILENCE_MS + 4000 + 300))).toBeLessThanOrEqual(50);
  });

  it("a slow transcript with the phone not reporting 'transcribing': the first clause is not sent alone after a 1.5 s pause", async () => {
    const t = setup();
    await t.c.begin(); t.start();
    const a = t.clause(0, "I want to move the meeting.", 900);
    const b = t.clause(a.voicedEnd + 1500, "Because Sam is away.", 1700);
    await t.run([...a.events, ...b.events], b.voicedEnd + SILENCE_MS + 1700 + 6000);
    expect(t.sent.map(x => x.text)).toEqual(["I want to move the meeting. Because Sam is away."]);
  });

  it("Just listen on: the turn timer never arms and nothing is submitted by timers", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    t.start();
    const a = t.clause(0, "Please send the report to Sam.", 900);
    await t.run(a.events, a.voicedEnd + 12000);
    expect(t.sent).toHaveLength(0);
  });

  it("mute during the wait: the pending text still goes out at its normal time (mute stops the microphone, not the message already heard)", async () => {
    const t = setup();
    await t.c.begin(); t.start();
    t.emit({ type: "state", state: "listening" });
    const a = t.clause(0, "Please send the report to Sam.", 900);
    await t.run([...a.events, [a.voicedEnd + 2000, () => t.c.toggleMute()]], a.voicedEnd + 8000);
    expect(t.sent.map(x => x.text)).toEqual(["Please send the report to Sam."]);
    expect(Math.abs(t.sent[0].atMs - (a.voicedEnd + SEND_AFTER_SPEECH_MS))).toBeLessThanOrEqual(100);
  });

  it("classifyPending: complete only with terminal punctuation; dangling words and missing punctuation are unfinished", () => {
    for (const text of ["Please send it to Sam.", "Is that right?", "Stop!", 'He said "go."', "(that is the plan.)", "Let's check you in.", "Then we ship it."]) expect(classifyPending(text), text).toMatchObject({ complete: true });
    for (const text of [
      "I want to move the meeting because", "this'cause", "this 'cause", "so", "That works so", "the thing that", "the one which", "a list of", "we are in", "I need a", "because of", "such as", "in order to", "as well as", "so that",
      "since", "if", "I can", "it is", "Okay,", "wait…", "well -", "and.", "No terminal punctuation here", "", "I was going to um.", "because of the",
    ]) expect(classifyPending(text), text).toMatchObject({ complete: false });
    expect(classifyPending("so that").rule).toMatch(/^trailing_word:/);
    expect(classifyPending("Okay,").rule).toBe("continuation_mark");
  });

  it("manual Send (Just listen -> Send) sends immediately, even with a pause-sounding tail", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    t.start();
    const a = t.clause(0, "I want to move the meeting because", 900);
    await t.run(a.events, a.voicedEnd + SILENCE_MS + 900 + 1);
    expect(t.sent).toHaveLength(0);
    const before = t.elapsed();
    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent.map(s => s.text)).toEqual(["I want to move the meeting because"]);
    expect(t.sent[0].atMs - before).toBe(0);
  });

  it("barge-in during spoken playback stops the playback right away", async () => {
    const t = setup({ speak: true });
    await t.c.begin();
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "What is the plan?" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    const user = { id: "u1", role: "user", text: `What is the plan?${VOICE_CALL_SUFFIX}` };
    t.c.observeThread({ busy: true, messages: [user] });
    t.c.observeThread({ busy: false, messages: [user, { id: "a1", role: "assistant", text: "<spoken>Here is the plan.</spoken>" }] });
    await vi.advanceTimersByTimeAsync(0);
    t.emit({ type: "tts-start" });
    expect(t.c.getSnapshot().speaking).toBe(true);
    t.emit({ type: "speech-start" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.io.stopSpeaking).toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);
  });
});
