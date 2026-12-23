/**
 * Smart-turn timing: the native end-of-turn model reports `turnComplete` (0..1) with every segment.
 * A complete turn goes out 800 ms after the end of voiced audio (never sooner than 150 ms after the transcript), an unfinished one after 3 s,
 * and open speech / an in-flight transcription may hold a send only for a bounded time. A missing verdict keeps the legacy 3 s / 5.5 s timing (loudly).
 * Just listen is unchanged: nothing is sent until the button is pressed again, then ONE message.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceCallController, clearListenSessions, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { setVoiceLogMirror } from "../conversation/voiceLog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const SPEECH_MS = 2000; // length of each spoken clause
const DETECTOR_MS = 300; // segment-end arrives this long after the end of voiced audio
type Sent = { text: string; atMs: number };
type Log = { event: string; fields: Record<string, unknown> };

function setup(opts: { recoveryKey?: string; detectorSilenceMs?: number } = {}) {
  let handler: (e: CallEvent) => void = () => {};
  const sent: Sent[] = [];
  const logs: Log[] = [];
  setVoiceLogMirror((event, { t, ...fields }) => { expect(typeof t).toBe("number"); logs.push({ event, fields }); }); // `t` = the phone's own clock, added by voiceLog
  let base = 0;
  const io: CallIo = {
    duplex: true, detectorSilenceMs: opts.detectorSilenceMs,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
  };
  const thread: CallThread = {
    isBusy: () => false,
    stopTurn: vi.fn(async () => {}),
    sendText: vi.fn(async (t: string) => { sent.push({ text: t, atMs: Date.now() - base }); }),
  };
  const c = new VoiceCallController(io, () => thread, { speak: false, mode: "queue" }, undefined, undefined, opts.recoveryKey);
  const emit = (e: CallEvent) => handler(e);
  const start = () => { base = Date.now(); };
  const elapsed = () => Date.now() - base;
  const run = async (events: [number, () => void][], untilMs: number) => {
    for (const [at, fn] of [...events].sort((a, b) => a[0] - b[0])) {
      const wait = at - elapsed();
      if (wait > 0) await vi.advanceTimersByTimeAsync(wait);
      fn();
    }
    const rest = untilMs - elapsed();
    if (rest > 0) await vi.advanceTimersByTimeAsync(rest);
  };
  /** One spoken clause starting at `onsetMs`; voiced audio ends SPEECH_MS later; its transcript lands `transcriptAfterEndMs` after that. */
  const clause = (onsetMs: number, text: string, turnComplete: number | null | undefined, transcriptAfterEndMs = 500, speechMs = SPEECH_MS) => {
    const voicedEnd = onsetMs + speechMs;
    const segment: CallEvent = turnComplete === undefined ? { type: "segment", text } : { type: "segment", text, turnComplete };
    const events: [number, () => void][] = [
      [onsetMs, () => { emit({ type: "speech-start" }); emit({ type: "state", state: "speech" }); }],
      [voicedEnd + DETECTOR_MS, () => { emit({ type: "segment-end", msSinceVoiced: DETECTOR_MS }); emit({ type: "state", state: "listening" }); }],
      [voicedEnd + transcriptAfterEndMs, () => { emit(segment); }],
    ];
    return { voicedEnd, events };
  };
  const logged = (event: string) => logs.filter(l => l.event === event);
  return { c, thread, sent, logs, logged, emit, start, run, clause, elapsed };
}
type T = ReturnType<typeof setup>;

const begin = async (t: T) => { await t.c.begin(); t.emit({ type: "state", state: "listening" }); t.start(); };

describe("smart turn (duplex, queue mode)", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); clearListenSessions(); });
  afterEach(() => { vi.useRealTimers(); setVoiceLogMirror(null); });

  it("(a) a complete turn goes out ~800 ms after the end of voice, not 3000", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.9, 500);
    await t.run(k.events, 790 + SPEECH_MS);
    expect(t.sent).toEqual([]);
    await t.run([], 6000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(k.voicedEnd + 800);
    expect(t.sent[0].atMs).toBeLessThan(k.voicedEnd + 1300);
    const timer = t.logged("voice_turn_timer").find(l => l.fields.decision === "model");
    expect(timer?.fields).toMatchObject({ turnComplete: 0.9, reason: "complete", targetMs: 800 });
    expect(t.logged("voice_turn_model_missing")).toEqual([]);
  });

  it("(b) a late transcript (1500 ms after voice end) goes out 150 ms after it", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.9, 1500);
    await t.run(k.events, 8000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(k.voicedEnd + 1650);
    expect(t.sent[0].atMs).toBeLessThan(k.voicedEnd + 1900);
  });

  it("(c) turnComplete 0.2 is unfinished: nothing before 3000 ms, sent at ~3000", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.2, 500);
    await t.run(k.events, k.voicedEnd + 2900);
    expect(t.sent).toEqual([]);
    await t.run([], 12_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(k.voicedEnd + 3000);
    expect(t.sent[0].atMs).toBeLessThan(k.voicedEnd + 3300);
  });

  it.each([["and", "I want to check the weather and"], ["a comma", "I want to check the weather,"], ["an ellipsis", "I want to check the weather..."], ["um", "I want to check the weather um"]])("(d) turnComplete 0.9 but the text ends with %s is still unfinished (3000)", async (_name, text) => {
    const t = setup(); await begin(t);
    const k = t.clause(0, text, 0.9, 500);
    await t.run(k.events, k.voicedEnd + 2900);
    expect(t.sent).toEqual([]);
    await t.run([], 12_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(k.voicedEnd + 3000);
    expect(t.sent[0].atMs).toBeLessThan(k.voicedEnd + 3300);
  });

  it("(d2) desktop path (no segment-end): end of voice = speech->transcribing change minus detectorSilenceMs", async () => {
    const t = setup({ detectorSilenceMs: 700 }); await begin(t);
    // Engine timeline: voiced audio ends at 2000, the segment closes 670 ms later (state transcribing), the transcript lands 95 ms after that.
    await t.run([
      [0, () => { t.emit({ type: "speech-start" }); t.emit({ type: "state", state: "speech" }); }],
      [2670, () => t.emit({ type: "state", state: "transcribing" })],
      [2765, () => { t.emit({ type: "segment", text: "What's the weather in Paris?", turnComplete: 0.9 }); t.emit({ type: "state", state: "listening" }); }],
    ], 10_000);
    const timer = t.logged("voice_turn_timer").find(l => l.fields.decision === "model");
    expect(timer?.fields.sinceEndOfVoiceMs).toBe(2765 - (2670 - 700)); // 795 ms after the estimated end of voice, not 0
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBe(2915); // max(1970 + 800, 2765 + 150)
  });

  it("(s1) short command: \"Stop.\" at turnComplete 0.02 is complete (800), rule short_command", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "Stop.", 0.02, 500);
    await t.run(k.events, 10_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(k.voicedEnd + 800);
    expect(t.sent[0].atMs).toBeLessThan(k.voicedEnd + 1300);
    expect(t.logged("voice_turn_timer").find(l => l.fields.decision === "model")?.fields).toMatchObject({ rule: "short_command", reason: "complete" });
  });

  it.each([["Um."], ["And."], ["No, wait,"], ["What is the weather today."]])("(s2) %s at turnComplete 0.02 stays unfinished (3000)", async text => {
    const t = setup(); await begin(t);
    const k = t.clause(0, text, 0.02, 500);
    await t.run(k.events, k.voicedEnd + 2900);
    expect(t.sent).toEqual([]);
    await t.run([], 12_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(k.voicedEnd + 3000);
  });

  it("(e) turnComplete 0.9 without terminal punctuation is complete (800)", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "what's the weather in Paris", 0.9, 500);
    await t.run(k.events, 10_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(k.voicedEnd + 800);
    expect(t.sent[0].atMs).toBeLessThan(k.voicedEnd + 1300);
  });

  it("(f) the user resumes before the send: the timer is cancelled and both segments go out as one message after the second decision", async () => {
    const t = setup(); await begin(t);
    const first = t.clause(0, "What's the weather in Paris?", 0.9, 500); // timer would fire at 2800
    const second = t.clause(2600, "And in London?", 0.9, 500, 800); // speech-start 2600, voiced end 3400, transcript 3900, send 4200 (inside the hold cap, 2800 + 1500)
    await t.run([...first.events, ...second.events], 4100);
    expect(t.sent).toEqual([]);
    await t.run([], 10_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].text).toBe("What's the weather in Paris? And in London?");
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(second.voicedEnd + 800);
    expect(t.sent[0].atMs).toBeLessThan(second.voicedEnd + 1300);
  });

  const reopen = (t: T, at: number): [number, () => void] => [at, () => { t.emit({ type: "speech-start" }); t.emit({ type: "state", state: "speech" }); }];

  it("(f2) speech reopens before the send and continues 5 s, then yields text: ONE merged message, never split", async () => {
    const t = setup(); await begin(t);
    const first = t.clause(0, "What's the weather in Paris?", 0.9, 500); // would fire at 2800
    const second = t.clause(2600, "And in London tomorrow evening?", 0.9, 500, 5000); // voiced end 7600, transcript 8100
    await t.run([...first.events, ...second.events], 20_000);
    expect(t.sent.map(x => x.text)).toEqual(["What's the weather in Paris? And in London tomorrow evening?"]);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(7600 + 800);
    expect(t.logged("voice_turn_hold_capped")).toEqual([]);
  });

  it("(f3) speech reopens before the send and that segment is dropped (desktop skipped): sent right away, hold released", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.9, 500); // fires at 2800
    await t.run([...k.events, reopen(t, 2600), [3400, () => { t.emit({ type: "notice", kind: "skipped", reason: "empty" }); }]], 3399);
    expect(t.sent).toEqual([]);
    await t.run([], 3500);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBe(3400);
    expect(t.logged("voice_turn_hold_released")).toHaveLength(1);
  });

  it("(f4) a dropped segment before the fire time releases the hold but the send still waits for its normal fire time", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.9, 500); // fires at 2800
    await t.run([...k.events, reopen(t, 2600), [2650, () => { t.emit({ type: "segment-end", msSinceVoiced: 0 }); t.emit({ type: "segment-dropped" }); t.emit({ type: "state", state: "listening" }); }]], 10_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBe(2800);
  });

  it("(f5) phone-style chain (reopen, drop, reopen, drop ...): sent after the FIRST drop", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.9, 500); // fires at 2800
    const chain: [number, () => void][] = [];
    for (let i = 0; i < 5; i++) {
      chain.push(reopen(t, 2600 + i * 3000));
      chain.push([2600 + i * 3000 + 1500, () => { t.emit({ type: "segment-end", msSinceVoiced: 1000 }); t.emit({ type: "state", state: "listening" }); t.emit({ type: "segment-dropped" }); }]);
    }
    await t.run([...k.events, ...chain], 30_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBe(4100); // first drop
    expect(t.logged("voice_turn_hold_released")).toHaveLength(1);
  });

  it("(g1) hold backstop, complete turn: endless speech-start (noise, never dropped) cannot hold the message more than 20000 ms past its fire time", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.9, 500); // transcript 2500, fires 2800
    await t.run([...k.events, reopen(t, 2600)], 30_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(2800 + 20000 - 1);
    expect(t.sent[0].atMs).toBeLessThanOrEqual(2800 + 20000 + 250);
    const capped = t.logged("voice_turn_hold_capped");
    expect(capped).toHaveLength(1);
    expect(capped[0].fields).toMatchObject({ speechOpen: true, engine: "speech", reason: "complete" });
    expect(Number(capped[0].fields.heldMs)).toBeGreaterThanOrEqual(20000);
  });

  it("(g2) hold cap, unfinished turn: endless speech is held at most 8000 ms past its fire time", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.2, 500); // fires 5000
    await t.run([...k.events, [2600, () => { t.emit({ type: "speech-start" }); t.emit({ type: "state", state: "speech" }); }]], 30_000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(5000 + 8000 - 1);
    expect(t.sent[0].atMs).toBeLessThanOrEqual(5000 + 8000 + 250);
    expect(t.logged("voice_turn_hold_capped")[0].fields).toMatchObject({ speechOpen: true, reason: "unfinished" });
  });

  it("(h1) turnComplete undefined (older host): legacy 3000 / 5500 timing, voice_turn_model_missing reason absent, no notice", async () => {
    const t = setup(); await begin(t);
    const done = t.clause(0, "What's the weather in Paris?", undefined, 500);
    await t.run(done.events, done.voicedEnd + 2900);
    expect(t.sent).toEqual([]);
    await t.run([], 6000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(done.voicedEnd + 3000);
    expect(t.sent[0].atMs).toBeLessThan(done.voicedEnd + 3300);
    const unfinished = t.clause(10_000, "what's the weather in Paris", undefined, 500);
    await t.run(unfinished.events, unfinished.voicedEnd + 5400);
    expect(t.sent).toHaveLength(1);
    await t.run([], 30_000);
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1].atMs).toBeGreaterThanOrEqual(unfinished.voicedEnd + 5500);
    expect(t.sent[1].atMs).toBeLessThan(unfinished.voicedEnd + 5800);
    expect(t.logged("voice_turn_model_missing").map(l => l.fields)).toEqual([{ reason: "absent" }]);
    expect(t.c.getSnapshot().notice ?? null).toBeNull();
  });

  it("(h2) turnComplete null (model error): legacy timing, one notice, one voice_turn_model_missing reason error per call", async () => {
    const t = setup(); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", null, 500);
    await t.run(k.events, k.voicedEnd + 2900);
    expect(t.sent).toEqual([]);
    expect(t.c.getSnapshot().notice).toBe("Turn detection is unavailable, so replies will be slower.");
    await t.run([], 6000);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].atMs).toBeGreaterThanOrEqual(k.voicedEnd + 3000);
    expect(t.sent[0].atMs).toBeLessThan(k.voicedEnd + 3300);
    expect(t.logged("voice_turn_model_missing").map(l => l.fields)).toEqual([{ reason: "error" }]);
    // A second failing turn is not reported again.
    const again = t.clause(20_000, "And in London?", null, 500);
    await t.run(again.events, 40_000);
    expect(t.sent).toHaveLength(2);
    expect(t.logged("voice_turn_model_missing")).toHaveLength(1);
  });
});

/** Just listen must not change: nothing is sent until the button is pressed again, then ONE message with everything, whatever turnComplete says. */
describe.each([
  ["thread call", undefined],
  ["Master Chief dashboard call (queue, speak off, recovery key)", "dashboard-commander-call"],
])("Just listen with smart turn: %s", (_name, recoveryKey) => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); clearListenSessions(); });
  afterEach(() => { vi.useRealTimers(); setVoiceLogMirror(null); });

  it("(i) five complete turns over 2 minutes plus endless speech: never sent; toggling off sends ONE message with all five in order", async () => {
    const t = setup({ recoveryKey }); await begin(t);
    t.c.setListenOnly(true, "test");
    const texts = ["First thing to note.", "Second thing to note.", "Third thing to note.", "Fourth thing to note.", "Fifth thing to note."];
    const events = texts.flatMap((text, i) => t.clause(i * 25_000, text, 0.99, 500).events);
    await t.run(events, 120_000);
    // Endless "speech" (background noise) on top.
    t.emit({ type: "speech-start" }); t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(t.sent).toEqual([]);
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    t.c.setListenOnly(false, "test");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(t.sent).toHaveLength(1);
    const positions = texts.map(x => t.sent[0].text.indexOf(x));
    expect(positions.every(p => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("(i2) Just listen switched on while a complete turn's 800 ms timer is pending cancels that send and buffers the text", async () => {
    const t = setup({ recoveryKey }); await begin(t);
    const k = t.clause(0, "What's the weather in Paris?", 0.9, 500); // fires at voicedEnd + 800
    await t.run(k.events, k.voicedEnd + 600);
    expect(t.sent).toEqual([]);
    t.c.setListenOnly(true, "test");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent).toEqual([]);
    expect(t.c.getSnapshot().listenWords).toBeGreaterThan(0);
    t.c.setListenOnly(false, "test");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].text).toContain("What's the weather in Paris?");
  });
});
