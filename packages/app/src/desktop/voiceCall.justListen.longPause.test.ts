/**
 * "Just listen" long-pause regression, phone path (duplex controller, spoken replies on, Master Chief style thread).
 * Acceptance: the whole listening session is ONE pending transcript. Before the explicit Send there are zero submitted messages,
 * zero reply starts (thread.sendText is the only way a reply or a delegated task can start from the call), zero TTS and zero
 * interrupt-stops, across long pauses, finalized segments, idle recording rolls, audio interruptions and engine state churn.
 * On Send both parts are submitted in order exactly once.
 *
 * Cases tagged FINDING encode a required invariant the current code does not meet (or characterise a bypass); see the comments.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LISTEN_NOTES_KEPT_NOTICE, LISTEN_SESSION_EXPIRY_MS, LISTEN_TOGGLE_COALESCE_MS, VoiceCallController, clearListenSessions, peekListenSession, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import type { LocalVoiceStatus } from "./localVoice";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const ready: LocalVoiceStatus = { enabled: true, setup: "ready", setupStep: null, setupError: null, voice: { id: "v", name: "Mac voice", attribution: "" }, voices: [], engine: "ready", engineError: null };

function setup(opts: { mode?: "interrupt" | "queue"; busy?: boolean; key?: string } = {}) {
  let handler: (e: CallEvent) => void = () => {};
  const local = {
    status: vi.fn(async () => ready), warm: vi.fn(async () => {}),
    speak: vi.fn(async (_s: { utterance: string; seq: number; text: string }) => {}),
    finish: vi.fn(async () => {}), stop: vi.fn(async () => {}), release: vi.fn(async () => {}),
  };
  const io: CallIo = {
    duplex: true,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    local,
  };
  const thread: CallThread = { isBusy: () => !!opts.busy, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const make = () => new VoiceCallController(io, () => thread, { speak: true, mode: opts.mode ?? "queue", local: true }, undefined, undefined, opts.key);
  let c = make();
  /** What CompanionCall does when the `client` prop changes identity: the old controller is torn down, a new one for the same thread appears. */
  const recreate = async () => { await c.end("teardown"); c = make(); return c; };
  const emit = (e: CallEvent) => handler(e);
  /** One finalized phrase the way the phone reports it: onset, speech, shell cuts the segment, the Mac transcribes, text lands, mic listening again. */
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
  /** One idle recording roll: the shell cuts a no-speech recording, the Mac returns empty text (segment-dropped), nothing else. */
  const idleRoll = async (transcribeMs = 400) => {
    emit({ type: "segment-end" });
    emit({ type: "state", state: "transcribing" });
    await vi.advanceTimersByTimeAsync(transcribeMs);
    emit({ type: "segment-dropped" });
    emit({ type: "notice", kind: "skipped", reason: "quiet" });
    emit({ type: "state", state: "listening" });
  };
  const sent = () => (thread.sendText as ReturnType<typeof vi.fn>).mock.calls.map(x => String(x[0]));
  /** Everything that would be a submission, a reply start, a delegated task, or speech. All must stay zero before Send. */
  const effects = () => ({
    submitted: sent().length,
    interruptStops: (thread.stopTurn as ReturnType<typeof vi.fn>).mock.calls.length,
    localSpeak: local.speak.mock.calls.length,
    ioSpeak: (io.speak as ReturnType<typeof vi.fn>).mock.calls.length,
    speaking: c.getSnapshot().speaking,
  });
  const quiet = { submitted: 0, interruptStops: 0, localSpeak: 0, ioSpeak: 0, speaking: false };
  const inOrder = (text: string, parts: string[]) => {
    const at = parts.map(p => text.indexOf(p));
    return at.every((v, i) => v >= 0 && (i === 0 || v > at[i - 1]));
  };
  return { get c() { return c; }, recreate, io, local, thread, emit, phrase, idleRoll, sent, effects, quiet, inOrder };
}

const PART_1A = "I want to restructure the onboarding flow";
const PART_1B = "and the first thing is the welcome screen";
const PART_2A = "second part is about pricing";
const PART_2B = "and finally the rollout plan for March";

describe("Just listen long pauses (phone path, duplex)", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); clearListenSessions(); });
  afterEach(() => vi.useRealTimers());

  it("(i) two parts with a 12 s pause, two finalized segments each: nothing submitted at any point; Send gives ONE message, part one then part two", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    expect(t.effects()).toEqual(t.quiet);

    await t.phrase(PART_1A);
    expect(t.effects()).toEqual(t.quiet);
    await vi.advanceTimersByTimeAsync(2000);
    await t.phrase(PART_1B);
    expect(t.effects()).toEqual(t.quiet);
    for (let s = 0; s < 12; s++) { await vi.advanceTimersByTimeAsync(1000); expect(t.effects()).toEqual(t.quiet); } // the breathe-and-think pause
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    await t.phrase(PART_2A);
    expect(t.effects()).toEqual(t.quiet);
    await vi.advanceTimersByTimeAsync(2000);
    await t.phrase(PART_2B);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.effects()).toEqual(t.quiet);
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    expect(t.c.getSnapshot().pending).toBe("");

    t.c.setListenOnly(false, "companion"); // Send
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.inOrder(t.sent()[0], [PART_1A, PART_1B, PART_2A, PART_2B])).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toHaveLength(1); // exactly once, nothing trails
  });

  it("(i-b) same session with the thread busy and mode 'interrupt': speech onset during the session never stops the agent turn", async () => {
    const t = setup({ mode: "interrupt", busy: true });
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    await vi.advanceTimersByTimeAsync(12_000);
    await t.phrase(PART_2A);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.effects()).toEqual(t.quiet);
  });

  it("(ii) a 45 s pause spanning idle recording rolls (empty/discarded segments, segment-dropped, skipped notices): still zero effects, one message on Send", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    await t.phrase(PART_1B);
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(9000); // each roll is ~9 s apart, 45 s in total
      await t.idleRoll();
      expect(t.effects()).toEqual(t.quiet);
      expect(t.c.getSnapshot().listenOnly).toBe(true);
    }
    // a late segment-dropped with nothing in flight must not underflow the in-flight counter
    t.emit({ type: "segment-dropped" });
    await t.phrase(PART_2A);
    await t.phrase(PART_2B);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.effects()).toEqual(t.quiet);
    expect(t.c.getSnapshot().listenWords).toBe([PART_1A, PART_1B, PART_2A, PART_2B].join(" ").split(" ").length);

    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.inOrder(t.sent()[0], [PART_1A, PART_1B, PART_2A, PART_2B])).toBe(true);
  });

  it("(iii) an audio-interruption pause and mic recovery between the parts: still one pending transcript, no submission", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    await t.phrase(PART_1B);
    t.emit({ type: "interruption", state: "began", reason: "siri" });
    t.emit({ type: "state", state: "paused" }); // not asked for by JS: recoverMic runs (0 / 500 / 1500 ms backoff)
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.effects()).toEqual(t.quiet);
    t.emit({ type: "interruption", state: "recovered" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    await t.phrase(PART_2A);
    await t.phrase(PART_2B);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.effects()).toEqual(t.quiet);
    expect(t.c.getSnapshot().listenOnly).toBe(true);

    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.inOrder(t.sent()[0], [PART_1A, PART_1B, PART_2A, PART_2B])).toBe(true);
  });

  it("(iii-b) every mic-recovery attempt fails (unrecovered interruption): the buffer is kept, nothing submitted, mode stays on", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    (t.io.setListening as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("session not active"));
    t.emit({ type: "interruption", state: "unrecovered", error: "AVAudioSession" });
    t.emit({ type: "state", state: "paused" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.effects()).toEqual(t.quiet);
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    expect(t.c.getSnapshot().listenWords).toBeGreaterThan(0);
  });

  it("(iv) engine paused/listening churn plus transcriptions that return empty text between the parts: one pending transcript", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    await t.phrase(PART_1B);
    for (let i = 0; i < 6; i++) {
      t.emit({ type: "state", state: "paused" });
      await vi.advanceTimersByTimeAsync(700);
      t.emit({ type: "state", state: "listening" });
      await vi.advanceTimersByTimeAsync(300);
      expect(t.effects()).toEqual(t.quiet);
    }
    // a transcription that comes back as whitespace: dropped by onSegment, not buffered, not submitted
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "transcribing" });
    await vi.advanceTimersByTimeAsync(500);
    t.emit({ type: "segment", text: "   " });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.effects()).toEqual(t.quiet);
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    await t.phrase(PART_2A);
    await t.phrase(PART_2B);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.effects()).toEqual(t.quiet);

    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.inOrder(t.sent()[0], [PART_1A, PART_1B, PART_2A, PART_2B])).toBe(true);
    expect(t.sent()[0].split("\n\n<voice-call>")[0]).toBe([PART_1A, PART_1B, PART_2A, PART_2B].join(" ")); // no stray whitespace segment
  });

  it("(v-a) a tap delivered twice within 50 ms is coalesced: the second is ignored and logged with both sources and the gap, the mode stays ON and part one and part two reach Send together", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.toggleListenOnly("shell_event");
    await vi.advanceTimersByTimeAsync(30);
    t.c.toggleListenOnly("companion"); // the duplicate
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    const dup = info.mock.calls.map(x => String(x[0])).filter(l => l.startsWith("voice_listen_only_duplicate_ignored ")).map(l => JSON.parse(l.slice("voice_listen_only_duplicate_ignored ".length)));
    expect(dup).toEqual([{ source: "companion", previousSource: "shell_event", gapMs: 30, on: true }]);
    info.mockRestore();

    await t.phrase(PART_1A);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(12_000);
    await t.phrase(PART_2A);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sent()).toEqual([]);
    t.c.toggleListenOnly("companion"); // a deliberate tap, seconds later
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.inOrder(t.sent()[0], [PART_1A, PART_2A])).toBe(true);
  });

  it("(v-b) a duplicate toggle delivered within 50 ms must not switch the mode back off (required: still on, parts buffered, one message on Send)", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.toggleListenOnly("companion");
    await vi.advanceTimersByTimeAsync(30);
    t.c.toggleListenOnly("companion"); // the same native tap, delivered twice
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    await t.phrase(PART_1A);
    await vi.advanceTimersByTimeAsync(12_000);
    await t.phrase(PART_2A);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sent()).toEqual([]);
  });

  it("(v-c) a duplicate tap on Send sends once and then re-enters Just listen (the second delivery turns the mode back ON)", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.toggleListenOnly("companion");
    await t.phrase(PART_1A);
    await vi.advanceTimersByTimeAsync(3000);
    t.c.toggleListenOnly("companion"); // Send
    await vi.advanceTimersByTimeAsync(0);
    t.c.toggleListenOnly("companion"); // duplicate of the same tap, 0 ms later
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    // Required: the duplicate must not silently start a new, invisible-to-the-user listening session.
    expect(t.c.getSnapshot().listenOnly).toBe(false);
  });

  it("(vi-a) thread/snapshot refreshes during the session (observeThread with busy flips and a new assistant message) start no speech and submit nothing", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    const msgs = [{ id: "u0", role: "user", text: "earlier message" }, { id: "a0", role: "assistant", text: "<spoken>earlier reply</spoken>" }] as never;
    for (let i = 0; i < 6; i++) {
      t.c.observeThread({ busy: i % 2 === 0, messages: msgs, failed: null } as never);
      await vi.advanceTimersByTimeAsync(5000);
    }
    t.c.observeThread({ busy: false, messages: [...(msgs as unknown as object[]), { id: "a1", role: "assistant", text: "<spoken>a late reply from before</spoken>" }] as never, failed: null } as never);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.effects()).toEqual(t.quiet);
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    await t.phrase(PART_2A);
    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.inOrder(t.sent()[0], [PART_1A, PART_2A])).toBe(true);
  });

  it("(vi-b) end() with the mode on never submits, whatever the reason: the session is preserved (mode on, buffer intact) and a begin() resumes it", async () => {
    for (const reason of ["connection", "thread_change", "teardown"] as const) {
      clearListenSessions();
      const t = setup({ key: `t-${reason}` });
      await t.c.begin();
      t.emit({ type: "state", state: "listening" });
      t.c.setListenOnly(true, "companion");
      await t.phrase(PART_1A);
      await t.phrase(PART_1B);
      await vi.advanceTimersByTimeAsync(12_000);
      await t.c.end(reason);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.sent()).toEqual([]);
      expect(t.c.getSnapshot().active).toBe(false);
      expect(peekListenSession(`thread:t-${reason}`)?.buffer).toEqual([PART_1A, PART_1B]);
    }
  });

  it("(vi-c) a restarted call (end then begin) resumes with the mode ON and part one intact; part two joins it and Send submits both once", async () => {
    const t = setup({ key: "thread-A" });
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    await t.c.end("connection");
    await t.c.begin(); // call restarted by the app
    t.emit({ type: "state", state: "listening" });
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    expect(t.c.getSnapshot().listenPreview).toContain(PART_1A);
    await t.phrase(PART_2A);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sent()).toEqual([]);
    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.inOrder(t.sent()[0], [PART_1A, PART_2A])).toBe(true);
    expect(peekListenSession("thread:thread-A")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sent()).toHaveLength(1);
  });

  it("(vii) connection lost and restored between part one and part two: zero submissions, mode still on, Send gives ONE message with both parts in order", async () => {
    const t = setup({ key: "thread-A" });
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    await t.phrase(PART_1B);
    await t.c.end("connection"); // CompanionCall: !connected
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.sent()).toEqual([]);
    expect(t.c.canResumeListen()).toBe(true); // CompanionCall resumes when the connection is back
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    await t.phrase(PART_2A);
    await t.phrase(PART_2B);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0].split("\n\n<voice-call>")[0]).toBe([PART_1A, PART_1B, PART_2A, PART_2B].join(" "));
  });

  it("(viii) controller recreated (new client identity) between the parts: the new controller for the same thread resumes with the mode on; one message on Send", async () => {
    const t = setup({ key: "thread-A" });
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    const fresh = await t.recreate();
    expect(fresh.getSnapshot().active).toBe(false);
    expect(fresh.canResumeListen()).toBe(true);
    await fresh.begin();
    t.emit({ type: "state", state: "listening" });
    expect(fresh.getSnapshot().listenOnly).toBe(true);
    await t.phrase(PART_2A);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sent()).toEqual([]);
    fresh.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.inOrder(t.sent()[0], [PART_1A, PART_2A])).toBe(true);
  });

  it("(viii-b) a recreated controller long after the teardown does not resume by itself (still keeps the session for an explicit begin)", async () => {
    const t = setup({ key: "thread-A" });
    await t.c.begin();
    t.c.setListenOnly(true, "companion");
    await t.c.end("teardown");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.c.canResumeListen()).toBe(false);
    expect(peekListenSession("thread:thread-A")).toBeDefined();
  });

  it("(ix) thread change mid-session: nothing submitted to either thread, and the other thread does not inherit the mode", async () => {
    const a = setup({ key: "thread-A" });
    const b = setup({ key: "thread-B" });
    await a.c.begin();
    a.emit({ type: "state", state: "listening" });
    a.c.setListenOnly(true, "companion");
    await a.phrase(PART_1A);
    await a.c.end("thread_change");
    await b.c.begin();
    b.emit({ type: "state", state: "listening" });
    expect(b.c.getSnapshot().listenOnly).toBe(false);
    expect(b.c.getSnapshot().listenWords).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(a.sent()).toEqual([]);
    expect(b.sent()).toEqual([]);
    expect(peekListenSession("thread:thread-B")).toBeUndefined();
    expect(peekListenSession("thread:thread-A")?.buffer).toEqual([PART_1A]);
  });

  it("(x) user hangup with a buffer: zero submissions and the whole text lands in the composer draft; the session is gone", async () => {
    const t = setup({ key: "thread-A" });
    const draft: string[] = [];
    t.c.listenNotesSink = text => { draft.push(text); };
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    await t.phrase(PART_1B);
    await t.c.end("user");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.sent()).toEqual([]);
    expect(draft).toEqual([`${PART_1A} ${PART_1B}`]);
    expect(peekListenSession("thread:thread-A")).toBeUndefined();
    await t.c.begin();
    expect(t.c.getSnapshot().listenOnly).toBe(false); // the hand-off ended the session
  });

  it("(xi) guard: a flush with any reason other than the explicit Send while the mode is on is blocked, logged at error level, and the text goes back to the buffer", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = setup({ key: "thread-A" });
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.setListenOnly(true, "companion");
    await t.phrase(PART_1A);
    const internals = t.c as unknown as { pendingParts: string[]; flush: (reason: string) => Promise<void> };
    for (const reason of ["autosend_timer", "hangup", "retry_unsent"]) {
      internals.pendingParts.push("stray text from a path nobody thought of");
      await internals.flush(reason);
    }
    expect(t.sent()).toEqual([]);
    const blocked = err.mock.calls.map(x => String(x[0])).filter(l => l.includes("voice_listen_guard_blocked")).map(l => JSON.parse(l));
    expect(blocked.map(b => b.reason)).toEqual(["autosend_timer", "hangup", "retry_unsent"]);
    expect(t.c.getSnapshot().listenPreview).toContain("stray text");
    t.c.setListenOnly(false, "companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain(PART_1A);
    expect(t.sent()[0]).toContain("stray text from a path nobody thought of");
    err.mockRestore();
  });

  it("(xii) a deliberate second tap 2 s after the first still works as Send (coalescing is only for duplicates)", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.c.toggleListenOnly("companion");
    await t.phrase(PART_1A);
    expect(LISTEN_TOGGLE_COALESCE_MS).toBeLessThan(2000);
    await vi.advanceTimersByTimeAsync(2000);
    t.c.toggleListenOnly("companion");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent()).toHaveLength(1);
    expect(t.sent()[0]).toContain(PART_1A);
  });

  // A preserved session is not a mode that survives hours: after LISTEN_SESSION_EXPIRY_MS it is handed over as text, never restored as a live mode, never submitted.
  describe("preserved session expiry (10 minutes)", () => {
    const preserve = async (t: ReturnType<typeof setup>, reason: "connection" | "teardown" | "user") => {
      await t.c.begin();
      t.emit({ type: "state", state: "listening" });
      t.c.setListenOnly(true, "companion");
      await t.phrase(PART_1A);
      await t.phrase(PART_1B);
      await t.c.end(reason);
    };

    it.each(["connection", "teardown"] as const)("(xiii-a) after a %s end, a begin() within 10 minutes still restores the mode and the notes", async reason => {
      const t = setup({ key: "thread-A" });
      await preserve(t, reason);
      await vi.advanceTimersByTimeAsync(LISTEN_SESSION_EXPIRY_MS - 1000);
      await t.c.begin();
      expect(t.c.getSnapshot().listenOnly).toBe(true);
      expect(t.c.getSnapshot().listenPreview).toContain(PART_1A);
    });

    it.each(["connection", "teardown"] as const)("(xiii-b) after a %s end, a begin() 10+ minutes later starts normal (mode OFF) and hands the notes to the composer draft, submitting nothing", async reason => {
      const t = setup({ key: "thread-A" });
      const draft: string[] = [];
      await preserve(t, reason);
      await vi.advanceTimersByTimeAsync(LISTEN_SESSION_EXPIRY_MS + 1000);
      t.c.listenNotesSink = text => { draft.push(text); };
      await t.c.begin();
      t.emit({ type: "state", state: "listening" });
      expect(t.c.getSnapshot().listenOnly).toBe(false);
      expect(t.c.getSnapshot().listenWords).toBe(0);
      expect(draft).toEqual([`${PART_1A} ${PART_1B}`]);
      expect(peekListenSession("thread:thread-A")).toBeUndefined();
      expect(t.sent()).toEqual([]);
      // a new call on the thread works as a normal call again: speech is auto-sent, not swallowed by the old session
      await t.phrase("Please check the pricing page.");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.sent()).toHaveLength(1);
      expect(t.sent()[0]).toContain("Please check the pricing page.");
      expect(t.sent()[0]).not.toContain(PART_1A);
    });

    it("(xiii-c) expired and no composer sink: the notes stay kept with the visible notice, the mode is OFF, and later speech is NOT held back by the old session", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const t = setup({ key: "thread-A" });
      await preserve(t, "user"); // no sink: kept with the notice at hangup too
      await vi.advanceTimersByTimeAsync(LISTEN_SESSION_EXPIRY_MS + 1000);
      await t.c.begin();
      t.emit({ type: "state", state: "listening" });
      expect(t.c.getSnapshot().listenOnly).toBe(false);
      expect(t.c.getSnapshot().notice).toBe(LISTEN_NOTES_KEPT_NOTICE);
      expect(peekListenSession("thread:thread-A")?.buffer).toEqual([PART_1A, PART_1B]);
      await t.phrase("Please check the pricing page.");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.sent()).toHaveLength(1);
      expect(t.sent()[0]).not.toContain(PART_1A);
      expect(peekListenSession("thread:thread-A")?.buffer).toEqual([PART_1A, PART_1B]); // untouched
      expect(err.mock.calls.map(x => String(x[0])).some(l => l.includes("voice_listen_handoff_unavailable"))).toBe(true);
      err.mockRestore();
    });
  });
});
