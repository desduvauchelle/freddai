import { addVoiceLogTap } from "../conversation/voiceLog";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIC_INTERRUPTED_MESSAGE, MIC_RECOVERY_DELAYS_MS, MIC_REOPEN_DELAY_MS, SEND_AFTER_SPEECH_MS, SEND_AFTER_UNFINISHED_MS, SEND_DELAY_MS, loadCallPrefs, loadCallSpeak, initialHostSpeak, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { LocalVoiceStatus } from "./localVoice";
import { callPhase, callPhaseLabel } from "./callPhase";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

function setup(opts: { busy?: boolean; speak?: boolean; mode?: "interrupt" | "queue" } = {}) {
  const calls: string[] = [];
  let handler: (e: CallEvent) => void = () => {};
  const io: CallIo = {
    start: vi.fn(async () => { calls.push("start"); }),
    stop: vi.fn(async () => { calls.push("stop"); }),
    setListening: vi.fn(async (l: boolean) => { calls.push(`listening:${l}`); }),
    speak: vi.fn(async (t: string) => { calls.push(`speak:${t}`); }),
    stopSpeaking: vi.fn(async () => { calls.push("stopSpeaking"); }),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
  };
  const state = { busy: opts.busy ?? false };
  const thread: CallThread = {
    isBusy: () => state.busy,
    stopTurn: vi.fn(async () => { calls.push("stopTurn"); }),
    sendText: vi.fn(async (t: string) => { calls.push(`send:${t}`); }),
  };
  const c = new VoiceCallController(io, () => thread, { speak: opts.speak ?? false, mode: opts.mode ?? "interrupt" });
  return { c, io, thread, calls, state, emit: (e: CallEvent) => handler(e) };
}

describe("VoiceCallController", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
  afterEach(() => vi.useRealTimers());

  it("applies a later native mute immediately despite delayed, failed and reordered mic replies", async () => {
    const t = setup();
    await t.c.begin();
    const startedAt = t.c.getSnapshot().startedAt!;
    const tap = (tap: number, target: boolean) => t.emit({ type: "control", control: "mute", tap, target, startedAt });
    let rejectOpen!: (e: Error) => void;
    vi.mocked(t.io.setListening).mockImplementationOnce(async () => {})
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectOpen = reject; }));
    tap(1, true);
    tap(2, false);
    tap(3, true);
    tap(2, false);
    expect(t.io.setListening).toHaveBeenCalledTimes(3);
    expect(t.io.setListening).toHaveBeenLastCalledWith(false, 3, false);
    rejectOpen(new Error("superseded"));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot()).toMatchObject({ muted: true, error: null });
    vi.mocked(t.io.setListening).mockRejectedValueOnce(new Error("activation failed"));
    tap(4, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot()).toMatchObject({ muted: true, error: "Could not resume the microphone: activation failed" });
    tap(5, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().muted).toBe(false);
    vi.mocked(t.io.setListening).mockRejectedValueOnce(new Error("bridge failed"));
    tap(6, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot()).toMatchObject({ muted: true, error: "Could not pause the microphone: bridge failed" });
  });

  it("accepts distinct fast listen and Send taps, ignores replay and waits for the last transcript", async () => {
    const t = setup();
    await t.c.begin();
    const startedAt = t.c.getSnapshot().startedAt!;
    const tap = (tap: number, target: boolean, at = startedAt) => t.emit({ type: "control", control: "listenOnly", tap, target, startedAt: at });
    tap(1, true);
    t.emit({ type: "segment-end" });
    tap(2, false);
    tap(1, true);
    expect(t.c.getSnapshot()).toMatchObject({ listenSending: true, listenOnly: true });
    expect(t.thread.sendText).not.toHaveBeenCalled();
    t.emit({ type: "segment", text: "one note" });
    await vi.advanceTimersByTimeAsync(1000);
    tap(2, false);
    tap(3, true, startedAt - 1);
    expect(t.c.getSnapshot().listenOnly).toBe(false);
    expect(t.thread.sendText).toHaveBeenCalledOnce();
  });

  it("reports response progress from dispatch through the first assistant text and completion", async () => {
    const t = setup();
    let acknowledge!: () => void;
    vi.mocked(t.thread.sendText).mockImplementationOnce(() => new Promise<void>(resolve => { acknowledge = resolve; }));
    const label = (busy = false) => callPhaseLabel(callPhase(t.c.getSnapshot(), busy));
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "segment", text: "Tell me more" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenCalledOnce();
    expect(label()).toBe("Thinking…");
    acknowledge();
    await vi.advanceTimersByTimeAsync(0);
    expect(label()).toBe("Thinking…");
    const user = { id: "u1", role: "user", text: "Tell me more" };
    t.c.observeThread({ busy: true, messages: [user] });
    expect(label(true)).toBe("Thinking…");
    const reply = { id: "a1", role: "assistant", text: "Here is more" };
    t.c.observeThread({ busy: true, messages: [user, reply] });
    expect(label(true)).toBe("Responding…");
    t.c.observeThread({ busy: false, messages: [user, reply] });
    expect(label()).toBe("Listening");
  });

  it("clears progress on send failure, cancellation and hangup", async () => {
    const t = setup();
    vi.mocked(t.thread.sendText).mockRejectedValueOnce(new Error("offline"));
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "segment", text: "First request" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.c.getSnapshot()).toMatchObject({ response: undefined, error: "Could not send speech: offline" });
    t.c.dismissError();
    t.emit({ type: "segment", text: "Second request" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.c.getSnapshot().response).toBe("thinking");
    t.c.cancelPendingResponse();
    expect(t.c.getSnapshot().response).toBeUndefined();
    t.emit({ type: "segment", text: "Third request" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.c.getSnapshot().response).toBe("thinking");
    await t.c.end();
    expect(t.c.getSnapshot()).toMatchObject({ active: false, response: undefined });
  });

  it("keeps measured microphone history during listening and clears muted samples", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    for (let i = 0; i < 30; i++) t.emit({ type: "level", level: 0.007 });
    expect(t.c.getSnapshot().levels).toHaveLength(24);
    expect(t.c.getSnapshot().levels?.at(-1)).toBe(0.007);
    t.c.toggleMute();
    t.emit({ type: "level", level: 0.5 });
    expect(t.c.getSnapshot().levels?.at(-1)).toBe(0);
    await t.c.end();
    t.emit({ type: "level", level: 1 });
    expect(t.c.getSnapshot().levels?.at(-1)).toBe(0);
  });

  it("surfaces the microphone echo-cancellation fallback", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "notice", kind: "half_duplex", message: "Echo cancellation isn't available" });
    expect(t.c.getSnapshot().notice).toBe("Echo cancellation isn't available");
  });

  it("uses text replies and queues speech even with legacy spoken-call preferences", () => {
    expect(loadCallPrefs()).toEqual({ speak: false, mode: "queue" });
    localStorage.setItem("freddai.voiceCall.prefs", JSON.stringify({ speak: true, mode: "interrupt" }));
    expect(loadCallPrefs()).toEqual({ speak: false, mode: "queue" });
  });

  it("serializes accepted utterances without pausing capture while dispatch is pending", async () => {
    const t = setup({ mode: "queue", busy: true });
    let finish!: () => void;
    vi.mocked(t.thread.sendText).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await t.c.begin();
    t.emit({ type: "segment", text: "first task" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.emit({ type: "speech-start" });
    t.emit({ type: "segment", text: "second task" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenCalledTimes(1);
    expect(t.io.setListening).not.toHaveBeenCalled();
    expect(t.thread.stopTurn).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.thread.sendText).toHaveBeenNthCalledWith(2, "second task");
  });

  it("holds a pending turn while the speaker continues", async () => {
    const t = setup({ mode: "queue" });
    await t.c.begin();
    t.emit({ type: "segment", text: "first part" });
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS * 2);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    t.emit({ type: "state", state: "transcribing" });
    t.emit({ type: "segment", text: "second part" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenCalledWith("first part second part");
  });

  it("resends failed speech first, in order, with the next speech; a failed resend keeps everything and Retry delivers it", async () => {
    const t = setup({ mode: "queue" });
    vi.mocked(t.thread.sendText).mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("still offline"));
    await t.c.begin();
    t.emit({ type: "segment", text: "keep this instruction" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.emit({ type: "segment", text: "later instruction" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenLastCalledWith("keep this instruction later instruction");
    expect(t.c.getSnapshot().failed).toBe("keep this instruction later instruction");
    expect(t.c.getSnapshot().error).toContain("still offline");
    t.c.retryFailed();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.thread.sendText).toHaveBeenLastCalledWith("keep this instruction later instruction");
    expect(t.thread.sendText).toHaveBeenCalledTimes(3);
    expect(t.c.getSnapshot().failed).toBe("");
    expect(t.c.getSnapshot().error).toBeNull();
  });

  it("recovers failed speech after hangup and controller replacement without starting the microphone", async () => {
    const t = setup({ mode: "queue" });
    const first = new VoiceCallController(t.io, () => t.thread, loadCallPrefs(), SEND_DELAY_MS, undefined, "thread-a");
    vi.mocked(t.thread.sendText).mockRejectedValueOnce(new Error("offline"));
    await first.begin();
    first.handle({ type: "segment", text: "keep after hangup" });
    await first.end();
    await vi.advanceTimersByTimeAsync(0);
    const recovered = new VoiceCallController(t.io, () => t.thread, loadCallPrefs(), SEND_DELAY_MS, undefined, "thread-a");
    expect(recovered.getSnapshot().failed).toBe("keep after hangup");
    const other = new VoiceCallController(t.io, () => t.thread, loadCallPrefs(), SEND_DELAY_MS, undefined, "thread-b");
    expect(other.getSnapshot().failed).toBe("");
    recovered.retryFailed();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.thread.sendText).toHaveBeenLastCalledWith("keep after hangup");
    expect(recovered.getSnapshot().failed).toBe("");
    expect(t.io.start).toHaveBeenCalledTimes(1);
  });

  it("bundles consecutive segments into one message", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "speech-start" });
    t.emit({ type: "segment", text: "hello" });
    expect(t.c.getSnapshot().pending).toBe("hello");
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS - 100);
    t.emit({ type: "speech-start" });
    t.emit({ type: "segment", text: "world" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS - 1);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.thread.sendText).toHaveBeenCalledTimes(1);
    expect(t.thread.sendText).toHaveBeenCalledWith("hello world");
    expect(t.c.getSnapshot().pending).toBe("");
  });

  it("drops punctuation-only utterances and purges voice queue on end", async () => {
    const t = setup();
    const purge = vi.fn().mockResolvedValue(undefined);
    (t.thread as { purgeVoiceQueue?: unknown }).purgeVoiceQueue = purge;
    await t.c.begin();
    t.emit({ type: "segment", text: "." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().pending).toBe("");
    await t.c.end();
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it("shows a transient notice when a segment is skipped or the 60 s cut fires, then clears it", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "notice", kind: "skipped" });
    expect(t.c.getSnapshot().notice).toBe("Didn't catch that");
    vi.advanceTimersByTime(3900);
    expect(t.c.getSnapshot().notice).toBe("Didn't catch that");
    vi.advanceTimersByTime(200);
    expect(t.c.getSnapshot().notice).toBeNull();
    t.emit({ type: "notice", kind: "forced_cut" });
    expect(t.c.getSnapshot().notice).toBe("Couldn't hear a pause, sent anyway");
    await t.c.end();
    expect(t.c.getSnapshot().notice).toBeNull();
    expect(t.thread.sendText).not.toHaveBeenCalled();
  });

  it("speech-start does not strand an already completed utterance", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "segment", text: "one" });
    await vi.advanceTimersByTimeAsync(600);
    t.emit({ type: "speech-start" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.thread.sendText).toHaveBeenCalledWith("one");
    expect(t.c.getSnapshot().pending).toBe("");
  });

  it("interrupt mode stops the turn only when the agent is busy", async () => {
    const t = setup({ busy: false });
    await t.c.begin();
    t.emit({ type: "speech-start" });
    expect(t.thread.stopTurn).not.toHaveBeenCalled();
    t.state.busy = true;
    t.emit({ type: "speech-start" });
    expect(t.thread.stopTurn).toHaveBeenCalledTimes(1);
  });

  it("queue mode never stops the turn", async () => {
    const t = setup({ busy: true, mode: "queue" });
    await t.c.begin();
    t.emit({ type: "speech-start" });
    t.emit({ type: "segment", text: "later" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.stopTurn).not.toHaveBeenCalled();
    expect(t.thread.sendText).toHaveBeenCalledWith("later");
  });

  it("times the first reply content once without logging the words or counting partial markup", async () => {
    const events: Record<string, unknown>[] = [];
    const remove = addVoiceLogTap((name, fields) => { if (name === "voice_timing") events.push(fields); });
    try {
      const t = setup({ speak: true });
      await t.c.begin();
      t.emit({ type: "segment", text: "Private question?" });
      await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
      const user = { id: "u1", role: "user", text: "Private question?" + VOICE_CALL_SUFFIX };
      for (const text of [" ", "<spo", "<spoken> "]) {
        t.c.observeThread({ busy: true, messages: [user, { id: "a", role: "assistant", text }] });
      }
      expect(events.map(e => e.phase)).toEqual(["submit", "dispatch"]);
      for (const busy of [true, false]) {
        t.c.observeThread({ busy, messages: [user, { id: "a", role: "assistant", text: "<spoken>Private answer.</spoken>" }] });
      }
      expect(events.map(e => e.phase)).toEqual(["submit", "dispatch", "view_first_text"]);
      expect(JSON.stringify(events)).not.toContain("Private");
    } finally { remove(); }
  });
  it("requests and speaks Freddy by name, pausing and resuming the mic", async () => {
    const t = setup({ speak: true });
    await t.c.begin();
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "What is your name?" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenCalledWith(`What is your name?${VOICE_CALL_SUFFIX}`);
    expect(t.thread.sendText).toHaveBeenCalledWith(expect.stringContaining("Freddy for any spoken self-reference by name, pronounced FRED-ee"));
    // optimistic user message, agent working
    const user = { id: "u1", role: "user", text: `What is your name?${VOICE_CALL_SUFFIX}` };
    t.c.observeThread({ busy: true, messages: [user] });
    expect(t.io.speak).not.toHaveBeenCalled();
    t.c.observeThread({ busy: false, messages: [user, { id: "a1", role: "assistant", text: "<spoken>I’m Freddy.</spoken>\n\nDetails" }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls.slice(-2)).toEqual(["listening:false", "speak:I’m Freddy."]);
    expect(t.c.getSnapshot().speaking).toBe(true);
    t.emit({ type: "tts-end" });
    expect(t.calls.at(-1)).not.toBe("listening:true");
    await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS);
    expect(t.calls.at(-1)).toBe("listening:true");
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("does not re-speak an older reply while a newer message is pending", async () => {
    const t = setup({ speak: true });
    await t.c.begin();
    const old = [{ id: "u0", role: "user", text: `x${VOICE_CALL_SUFFIX}` }, { id: "a0", role: "assistant", text: "<spoken>Old.</spoken>" }];
    t.c.observeThread({ busy: false, messages: old });
    t.emit({ type: "segment", text: "again" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.c.observeThread({ busy: false, messages: old });
    expect(t.io.speak).not.toHaveBeenCalled();
  });

  it("stopSpeaking resumes listening unless muted", async () => {
    const t = setup({ speak: true });
    await t.c.begin();
    t.emit({ type: "tts-start" });
    t.c.toggleMute();
    t.c.stopSpeaking();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.io.stopSpeaking).toHaveBeenCalled();
    expect(t.calls).not.toContain("listening:true");
  });

  it("surfaces send failures and engine errors loudly", async () => {
    const t = setup();
    (t.thread.sendText as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("boom"));
    await t.c.begin();
    t.emit({ type: "segment", text: "hi" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.c.getSnapshot().error).toContain("boom");
    t.c.dismissError();
    t.emit({ type: "state", state: "error", error: "no mic" });
    expect(t.c.getSnapshot().error).toBe("no mic");
  });

  it("persists speak and mode", async () => {
    const t = setup();
    t.c.setSpeak(true); t.c.setMode("queue");
    expect(JSON.parse(localStorage.getItem("freddai.voiceCall.prefs")!)).toEqual({ speak: true, mode: "queue" });
  });

  it("end stops the call and read-out", async () => {
    const t = setup();
    await t.c.begin();
    await t.c.end();
    expect(t.io.stop).toHaveBeenCalled();
    expect(t.io.stopSpeaking).toHaveBeenCalled();
    expect(t.c.getSnapshot().active).toBe(false);
  });

  it("records the start time while active and clears it on end", async () => {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const t = setup();
    expect(t.c.getSnapshot().startedAt).toBeNull();
    await t.c.begin();
    expect(t.c.getSnapshot().startedAt).toBe(Date.parse("2026-01-01T00:00:00Z"));
    await t.c.end();
    expect(t.c.getSnapshot().startedAt).toBeNull();
  });
});

describe("VoiceCallController with local voice", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const ready: LocalVoiceStatus = { enabled: true, setup: "ready", setupStep: null, setupError: null, voice: { id: "v", name: "Ada", attribution: "A" }, voices: [], engine: "stopped", engineError: null };
  function setupLocal(opts: { duplex?: boolean; local?: boolean; speak?: boolean; status?: object } = {}) {
    const calls: string[] = [];
    let handler: (e: CallEvent) => void = () => {};
    const local = {
      status: vi.fn(async () => ({ ...ready, ...opts.status })),
      warm: vi.fn(async () => { calls.push("warm"); }),
      speak: vi.fn(async (s: { utterance: string; seq: number; text: string }) => { calls.push(`speak:${s.seq}:${s.text}`); }),
      finish: vi.fn(async () => { calls.push("finish"); }),
      stop: vi.fn(async () => { calls.push("local-stop"); }),
      release: vi.fn(async () => { calls.push("release"); }),
    };
    const io: CallIo = {
      duplex: opts.duplex, start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      setListening: vi.fn(async (l: boolean) => { calls.push(`listening:${l}`); }),
      speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
      listen: vi.fn(async h => { handler = h; return () => {}; }),
      local,
    };
    const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
    const c = new VoiceCallController(io, () => thread, { speak: opts.speak ?? true, mode: "queue", local: opts.local ?? true });
    return { c, io, local, thread, calls, emit: (e: CallEvent) => handler(e) };
  }
  const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
  async function ask(t: ReturnType<typeof setupLocal>, existing: { id: string; role: string; text: string }[] = []) {
    t.c.observeThread({ busy: false, messages: existing });
    t.emit({ type: "segment", text: "hi" }); // no terminal punctuation: a duplex call waits SEND_AFTER_UNFINISHED_MS (was SEND_DELAY_MS)
    await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS);
    t.c.observeThread({ busy: true, messages: [...existing, user] });
  }
  const reply = (text: string) => ({ id: "a1", role: "assistant", text });

  it.each([
    ["breath", "Compare the timelines", 350, "and show me the differences."],
    ["thought", "I want you to.", 2300, "compare the two timelines."],
    ["thought", "For the launch plan,", 2300, "include the staffing costs."],
  ])("keeps a %s pause inside one desktop call turn", async (_kind, first, gap, last) => {
    const t = setupLocal({ duplex: true });
    await t.c.begin();
    // Simulate the transcript arriving after the native one-second endpoint.
    t.emit({ type: "segment", text: String(first) });
    await vi.advanceTimersByTimeAsync(Number(gap));
    expect(t.thread.sendText).not.toHaveBeenCalled();
    expect(t.local.speak).not.toHaveBeenCalled();
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    await vi.advanceTimersByTimeAsync(1500);
    t.emit({ type: "state", state: "transcribing" });
    await vi.advanceTimersByTimeAsync(900);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    t.emit({ type: "segment", text: String(last) });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_SPEECH_MS); // was SEND_DELAY_MS: a complete sentence now waits 3 s
    const text = first + " " + last + VOICE_CALL_SUFFIX;
    expect(t.thread.sendText).toHaveBeenCalledExactlyOnceWith(text);
    t.c.observeThread({ busy: false, messages: [{ ...user, text }, reply("<spoken>Here is the comparison.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).toHaveBeenCalledOnce();
  });

  it("submits an unfinished fragment if the speaker remains quiet", async () => {
    const t = setupLocal({ duplex: true });
    await t.c.begin();
    t.emit({ type: "segment", text: "There is one thing that I want to" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS - 1); // was 2999 / 1: an unfinished fragment waits 5.5 s
    expect(t.thread.sendText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.thread.sendText).toHaveBeenCalledExactlyOnceWith("There is one thing that I want to" + VOICE_CALL_SUFFIX);
  });

  it("dispatches a finished thought at the normal deadline and speaks the available reply", async () => {
    const t = setupLocal({ duplex: true });
    await t.c.begin();
    t.emit({ type: "segment", text: "Summarize the launch plan." });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_SPEECH_MS - 1); // was SEND_DELAY_MS - 1
    expect(t.thread.sendText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const text = "Summarize the launch plan." + VOICE_CALL_SUFFIX;
    expect(t.thread.sendText).toHaveBeenCalledExactlyOnceWith(text);
    t.c.observeThread({ busy: false, messages: [{ ...user, text }, reply("<spoken>Here is the summary.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).toHaveBeenCalledOnce();
  });

  it("holds a reply through continuous speech and keeps capturing when queued audio is interrupted", async () => {
    const t = setupLocal({ duplex: true });
    await t.c.begin();
    await ask(t);
    t.emit({ type: "state", state: "speech" });
    const messages = [user, reply("<spoken>First sentence. More to follow.</spoken>")];
    t.c.observeThread({ busy: false, messages });
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.local.speak).not.toHaveBeenCalled();
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).toHaveBeenCalled();
    expect(t.io.setListening).not.toHaveBeenCalledWith(false);
    t.emit({ type: "speech-start" });
    expect(t.local.stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(false);
    t.emit({ type: "segment-end" }); // the barge-in speech ends before its text lands, as the phone reports it
    t.emit({ type: "segment", text: "Keep going" });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS); // was SEND_DELAY_MS (no terminal punctuation)
    expect(t.thread.sendText).toHaveBeenLastCalledWith("Keep going" + VOICE_CALL_SUFFIX);
  });

  it("stops the named message while leaving speech enabled, then sends full text with speech off", async () => {
    const t = setupLocal({ duplex: true });
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>Hello.</spoken> Full written answer.")] });
    await vi.advanceTimersByTimeAsync(0);
    const id = t.local.speak.mock.calls[0][0].utterance;
    t.emit({ type: "tts-start", utterance: id });
    expect(t.c.getSnapshot().spokenMessageId).toBe("a1");
    t.c.stopReadingMessage();
    expect(t.local.stop).toHaveBeenCalledWith(id);
    expect(t.c.getSnapshot().speak).toBe(true);
    t.c.setSpeak(false);
    t.emit({ type: "segment", text: "Explain in detail" });
    await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS); // was SEND_DELAY_MS (no terminal punctuation)
    expect(t.thread.sendText).toHaveBeenLastCalledWith("Explain in detail");
    expect(t.c.getSnapshot().muted).toBe(false);
  });

  describe("persisted Speak replies choice on the host", () => {
    /** What the hook does at start(): decide the initial flag from the persisted choice, then construct. */
    function hostCall(local = true) {
      const t = setupLocal({ local, speak: initialHostSpeak(false, local, loadCallSpeak()) });
      return t;
    }
    it("defaults to speaking when nothing is persisted", () => {
      expect(loadCallSpeak()).toBe(true);
      expect(initialHostSpeak(false, true, loadCallSpeak())).toBe(true);
      expect(initialHostSpeak(false, false, true)).toBe(false);
    });
    it("persisted off: new call starts with speak false, prepares nothing, speaks nothing, no voice suffix", async () => {
      localStorage.setItem("freddai.call.speak", "false");
      const t = hostCall();
      expect(t.c.getSnapshot().speak).toBe(false);
      await t.c.begin();
      await vi.advanceTimersByTimeAsync(0);
      expect(t.local.warm).not.toHaveBeenCalled();
      expect(t.local.status).not.toHaveBeenCalled();
      t.c.observeThread({ busy: false, messages: [] });
      t.emit({ type: "segment", text: "hi" });
      await vi.advanceTimersByTimeAsync(SEND_AFTER_UNFINISHED_MS);
      expect(t.thread.sendText).toHaveBeenCalledOnce();
      expect(vi.mocked(t.thread.sendText).mock.calls[0][0]).not.toContain(VOICE_CALL_SUFFIX);
      t.c.observeThread({ busy: true, messages: [user] });
      t.c.observeThread({ busy: false, messages: [user, reply("<spoken>Hello.</spoken> More.")] });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.local.speak).not.toHaveBeenCalled();
    });
    it("persisted on: new call speaks the reply", async () => {
      localStorage.setItem("freddai.call.speak", "true");
      const t = hostCall();
      expect(t.c.getSnapshot().speak).toBe(true);
      await t.c.begin();
      await ask(t);
      t.c.observeThread({ busy: false, messages: [user, reply("<spoken>Hello.</spoken> More.")] });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.local.speak).toHaveBeenCalled();
    });
    it("toggle off then a new call stays off; off -> on round-trips", async () => {
      const first = hostCall();
      await first.c.begin();
      first.c.setSpeak(false);
      expect(localStorage.getItem("freddai.call.speak")).toBe("false");
      await first.c.end();
      const second = hostCall();
      expect(second.c.getSnapshot().speak).toBe(false);
      second.c.setSpeak(true);
      expect(localStorage.getItem("freddai.call.speak")).toBe("true");
      expect(hostCall().c.getSnapshot().speak).toBe(true);
    });
    it("turning speak on mid-call prepares local voice; turning it off stops speech", async () => {
      localStorage.setItem("freddai.call.speak", "false");
      const t = hostCall();
      await t.c.begin();
      await vi.advanceTimersByTimeAsync(0);
      expect(t.local.warm).not.toHaveBeenCalled();
      t.c.setSpeak(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.local.warm).toHaveBeenCalledTimes(1);
      t.c.setSpeak(false);
      expect(t.c.getSnapshot().speak).toBe(false);
      expect(localStorage.getItem("freddai.call.speak")).toBe("false");
    });
  });

  it("warms at call start and releases at call end, with speak enabled only for local voice", async () => {
    const t = setupLocal();
    expect(t.c.getSnapshot().speak).toBe(true);
    await t.c.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.warm).toHaveBeenCalledTimes(1);
    await t.c.end();
    expect(t.calls.slice(-2)).toEqual(["local-stop", "release"]);
    expect(t.io.stopSpeaking).not.toHaveBeenCalled();
  });

  it("sends sentences incrementally in order as the reply grows, then finishes at turn end", async () => {
    const t = setupLocal();
    await t.c.begin();
    await ask(t);
    expect(t.thread.sendText).toHaveBeenCalledWith(`hi${VOICE_CALL_SUFFIX}`);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>All chec")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).not.toHaveBeenCalled();
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>All checks are green. Two files were chan")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).toHaveBeenCalledTimes(1);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>All checks are green. Two files were changed.</spoken>\n\nDetails")] });
    await vi.advanceTimersByTimeAsync(0);
    // The closed spoken block ends the utterance at once (the written details may keep streaming); it is not finished a second time at turn end.
    expect(t.local.finish).toHaveBeenCalledTimes(1);
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>All checks are green. Two files were changed.</spoken>\n\nDetails")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls.filter(c => c.startsWith("speak") || c === "finish" || c.startsWith("listening"))).toEqual(["listening:false", "speak:0:All checks are green.", "speak:1:Two files were changed.", "finish"]);
    const ids = t.local.speak.mock.calls.map(c => c[0].utterance);
    expect(new Set(ids).size).toBe(1);
    expect(t.local.finish).toHaveBeenCalledWith(ids[0]);
    expect(t.io.speak).not.toHaveBeenCalled();
    // The reply is not spoken again by later renders.
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>All checks are green. Two files were changed.</spoken>\n\nDetails")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).toHaveBeenCalledTimes(2);
    expect(t.local.finish).toHaveBeenCalledTimes(1);
  });

  it("keeps the microphone closed between sentences and reopens it on the single tts-end", async () => {
    const t = setupLocal();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three. Four five six.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    t.emit({ type: "tts-start" });
    expect(t.calls.filter(c => c.startsWith("listening"))).toEqual(["listening:false"]);
    t.emit({ type: "tts-end" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls.filter(c => c.startsWith("listening"))).toEqual(["listening:false", "listening:true"].slice(0, 1));
    await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS);
    expect(t.calls.filter(c => c.startsWith("listening"))).toEqual(["listening:false", "listening:true"]);
  });

  describe("mic re-open delay after the voice ends", () => {
    const speakingCall = async () => {
      const t = setupLocal();
      await t.c.begin();
      await ask(t);
      t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three.</spoken>")] });
      await vi.advanceTimersByTimeAsync(0);
      t.emit({ type: "tts-start" });
      return t;
    };
    const opens = (t: ReturnType<typeof setupLocal>) => t.calls.filter(c => c === "listening:true").length;

    it("opens the mic only MIC_REOPEN_DELAY_MS after tts-end", async () => {
      const t = await speakingCall();
      t.emit({ type: "tts-end" });
      await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS - 1);
      expect(opens(t)).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(opens(t)).toBe(1);
    });

    it("keeps the mic closed when a new utterance starts inside the window", async () => {
      const t = await speakingCall();
      t.emit({ type: "tts-end" });
      await vi.advanceTimersByTimeAsync(100);
      t.emit({ type: "tts-start" });
      await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS * 2);
      expect(opens(t)).toBe(0);
    });

    it("is cancelled by mute and by hangup", async () => {
      const t = await speakingCall();
      t.emit({ type: "tts-end" });
      t.c.toggleMute();
      await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS * 2);
      expect(opens(t)).toBe(0);
      const u = await speakingCall();
      u.emit({ type: "tts-end" });
      await u.c.end();
      await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS * 2);
      expect(opens(u)).toBe(0);
    });

    it("re-opens immediately when speech was interrupted", async () => {
      const t = await speakingCall();
      t.c.stopSpeaking();
      await vi.advanceTimersByTimeAsync(0);
      expect(opens(t)).toBe(1);
    });
  });

  it("shows \"Ignored quiet audio\" for a quiet-skipped segment and the old wording for other skips", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "notice", kind: "skipped", reason: "quiet" });
    expect(t.c.getSnapshot().notice).toBe("Ignored quiet audio");
    t.emit({ type: "notice", kind: "skipped", reason: "empty" });
    expect(t.c.getSnapshot().notice).toBe("Didn't catch that");
  });

  it("never speaks messages that existed before the call and reads the first two sentences of a finished reply without a spoken block", async () => {
    const t = setupLocal();
    await t.c.begin();
    const old = [{ id: "u0", role: "user", text: `old${VOICE_CALL_SUFFIX}` }, { id: "a0", role: "assistant", text: "<spoken>Old news.</spoken>" }];
    await ask(t, old);
    t.c.observeThread({ busy: true, messages: [...old, user] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).not.toHaveBeenCalled();
    t.c.observeThread({ busy: false, messages: [...old, user, reply("A plain reply without the tag. It has sentences. The third stays silent.")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls.filter(c => c.startsWith("speak") || c === "finish")).toEqual(["speak:0:A plain reply without the tag.", "speak:1:It has sentences.", "finish"]);
  });

  it("does nothing local when local voice is disabled and keeps today's speak-at-end path", async () => {
    const t = setupLocal({ local: false, speak: false });
    expect(t.c.getSnapshot().speak).toBe(false);
    await t.c.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.warm).not.toHaveBeenCalled();
    await ask(t);
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>All checks are green.</spoken>")] });
    await t.c.end();
    expect(t.local.speak).not.toHaveBeenCalled();
    expect(t.local.release).not.toHaveBeenCalled();
    expect(t.io.stopSpeaking).toHaveBeenCalled();
  });

  it("shows the error and stays silent when a local speak rejects, with no say/remote fallback", async () => {
    const t = setupLocal();
    t.local.speak.mockRejectedValueOnce(new Error("engine crashed"));
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three. Four five six.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().error).toBe("Local voice: engine crashed");
    expect(t.io.speak).not.toHaveBeenCalled();
    expect(t.local.speak).toHaveBeenCalledTimes(1);
    expect(t.local.finish).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(t.calls).toContain("listening:true");
  });

  it("drops the outstanding spoken reply when the user starts speaking during generation", async () => {
    const t = setupLocal({ duplex: true });
    await t.c.begin();
    await ask(t);
    t.emit({ type: "speech-start" });
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>The old reply.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).not.toHaveBeenCalled();
  });

  it("stops the engine and stops feeding the reply on barge-in", async () => {
    const t = setupLocal();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>One two three. Four five")] });
    await vi.advanceTimersByTimeAsync(0);
    t.emit({ type: "tts-start" });
    t.emit({ type: "speech-start" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.stop).toHaveBeenCalledTimes(1);
    expect(t.io.stopSpeaking).not.toHaveBeenCalled();
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three. Four five six. Seven eight nine.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).toHaveBeenCalledTimes(1);
    expect(t.local.finish).not.toHaveBeenCalled();
  });

  it("refuses loudly when local voice is not set up or has no voice, and adds no spoken-reply suffix", async () => {
    const t = setupLocal({ status: { setup: "missing", voice: null } });
    await t.c.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().error).toBe("Local voice: not set up — open Voice settings");
    expect(t.local.warm).not.toHaveBeenCalled();
    t.c.observeThread({ busy: false, messages: [] });
    t.emit({ type: "segment", text: "hi" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenCalledWith("hi");
  });

  it("shows a loud, sticky error for a warm failure and a notice for warnings", async () => {
    const t = setupLocal();
    t.local.warm.mockRejectedValueOnce(new Error("model files missing"));
    await t.c.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().error).toBe("Local voice: model files missing");
    expect(t.c.getSnapshot().voiceLoading).toBe(false);
    t.emit({ type: "local-notice", level: "warn", code: "slow", message: "Speech is slow" });
    expect(t.c.getSnapshot().notice).toBe("Local voice: Speech is slow");
    expect(t.c.getSnapshot().error).toBe("Local voice: model files missing");
    t.emit({ type: "tts-start" });
    expect(t.c.getSnapshot().error).toBeNull();
    t.emit({ type: "local-notice", level: "error", code: "crash", message: "helper exited" });
    expect(t.c.getSnapshot().error).toBe("Local voice: helper exited");
    await t.c.end();
    expect(t.c.getSnapshot().error).toBeNull();
  });

  it("reports voiceLoading while the engine loads", async () => {
    const t = setupLocal();
    await t.c.begin();
    t.emit({ type: "local-status", status: { ...ready, engine: "loading" } });
    expect(t.c.getSnapshot().voiceLoading).toBe(true);
    t.emit({ type: "local-status", status: { ...ready, engine: "ready" } });
    expect(t.c.getSnapshot().voiceLoading).toBe(false);
  });

  describe("microphone recovery after an OS interruption (duplex)", () => {
    const opens = (t: ReturnType<typeof setupLocal>) => t.calls.filter(c => c === "listening:true").length;
    /** Duplex call mid-reply: speaking has started and the engine then reports a `paused` JS never asked for. */
    async function interruptedWhileSpeaking(opts: { muted?: boolean; speakFails?: boolean } = {}) {
      const t = setupLocal({ duplex: true });
      if (opts.speakFails) t.local.speak.mockRejectedValueOnce(new Error("playback broke"));
      await t.c.begin();
      t.emit({ type: "state", state: "listening" });
      await ask(t);
      if (opts.muted) { t.c.toggleMute(); await vi.advanceTimersByTimeAsync(0); }
      t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three.</spoken>")] });
      if (!opts.speakFails) { await vi.advanceTimersByTimeAsync(0); t.emit({ type: "tts-start" }); }
      t.emit({ type: "state", state: "paused" });
      return t;
    }

    it("resumes listening after the reply ends normally", async () => {
      const t = await interruptedWhileSpeaking();
      expect(t.c.getSnapshot().speaking).toBe(true);
      expect(opens(t)).toBe(0);
      t.emit({ type: "tts-end" });
      await vi.advanceTimersByTimeAsync(0);
      expect(opens(t)).toBe(1);
      expect(t.c.getSnapshot().error).toBeNull();
    });

    it("resumes listening after the reply is cancelled (barge-in / Stop)", async () => {
      const t = await interruptedWhileSpeaking();
      t.c.stopSpeaking();
      await vi.advanceTimersByTimeAsync(0);
      expect(opens(t)).toBe(1);
    });

    it("resumes listening after a playback error", async () => {
      const t = await interruptedWhileSpeaking({ speakFails: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.c.getSnapshot().speaking).toBe(false);
      expect(opens(t)).toBe(1);
    });

    it.each(["tts-end", "cancel", "error"])("does not touch the mic when the user muted (%s) and mute persists", async how => {
      const t = await interruptedWhileSpeaking({ muted: true, speakFails: how === "error" });
      const before = opens(t);
      if (how === "tts-end") t.emit({ type: "tts-end" });
      if (how === "cancel") t.c.stopSpeaking();
      await vi.advanceTimersByTimeAsync(MIC_RECOVERY_DELAYS_MS.reduce<number>((a, b) => a + b, 0) + 100);
      expect(opens(t)).toBe(before);
      expect(opens(t)).toBe(0);
      expect(t.c.getSnapshot().muted).toBe(true);
      // The playback error itself stays visible; no microphone message is invented while muted.
      expect(t.c.getSnapshot().error).toBe(how === "error" ? "Local voice: playback broke" : null);
    });

    it("recovers when the first resume fails and a later one succeeds, with no error phase", async () => {
      const t = setupLocal({ duplex: true });
      await t.c.begin();
      t.emit({ type: "state", state: "listening" });
      t.io.setListening = vi.fn(async (l: boolean) => { t.calls.push(`listening:${l}`); if (opens(t) === 1) throw new Error("The microphone is still interrupted"); });
      t.emit({ type: "state", state: "paused" });
      await vi.advanceTimersByTimeAsync(0);
      expect(opens(t)).toBe(1);
      expect(t.c.getSnapshot().error).toBeNull();
      await vi.advanceTimersByTimeAsync(MIC_RECOVERY_DELAYS_MS[1]);
      expect(opens(t)).toBe(2);
      await vi.advanceTimersByTimeAsync(5000);
      expect(opens(t)).toBe(2);
      expect(t.c.getSnapshot().error).toBeNull();
    });

    it("shows the specific message only after every attempt failed, and tapping the mic retries", async () => {
      const t = setupLocal({ duplex: true });
      await t.c.begin();
      t.emit({ type: "state", state: "listening" });
      let fail = true;
      t.io.setListening = vi.fn(async (l: boolean) => { t.calls.push(`listening:${l}`); if (fail) throw new Error("The microphone is still interrupted"); });
      t.emit({ type: "state", state: "paused" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(MIC_RECOVERY_DELAYS_MS[1]);
      expect(t.c.getSnapshot().error).toBeNull();
      await vi.advanceTimersByTimeAsync(MIC_RECOVERY_DELAYS_MS[2]);
      expect(opens(t)).toBe(MIC_RECOVERY_DELAYS_MS.length);
      expect(t.c.getSnapshot().error).toBe(MIC_INTERRUPTED_MESSAGE);
      fail = false;
      t.c.toggleMute();
      await vi.advanceTimersByTimeAsync(0);
      expect(t.c.getSnapshot().muted).toBe(false);
      expect(opens(t)).toBe(MIC_RECOVERY_DELAYS_MS.length + 1);
      expect(t.c.getSnapshot().error).toBeNull();
    });

    it("clears the message once the engine listens again", async () => {
      const t = setupLocal({ duplex: true });
      await t.c.begin();
      t.io.setListening = vi.fn(async () => { throw new Error("nope"); });
      t.emit({ type: "state", state: "paused" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.c.getSnapshot().error).toBe(MIC_INTERRUPTED_MESSAGE);
      t.emit({ type: "state", state: "listening" });
      expect(t.c.getSnapshot().error).toBeNull();
    });

    it("recovers when the shell reports its own retries ran out, even mid-reply", async () => {
      const t = await interruptedWhileSpeaking();
      t.emit({ type: "interruption", state: "unrecovered", error: "Session activation failed" });
      await vi.advanceTimersByTimeAsync(0);
      expect(opens(t)).toBe(1);
    });
  });

  describe("waveform while speaking", () => {
    const speakingLevel = async (duplex: boolean) => {
      const t = setupLocal({ duplex });
      await t.c.begin();
      await ask(t);
      t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three.</spoken>")] });
      await vi.advanceTimersByTimeAsync(0);
      t.emit({ type: "tts-start" });
      expect(t.c.getSnapshot().speaking).toBe(true);
      t.emit({ type: "level", level: 0.4 });
      return t.c.getSnapshot().levels?.at(-1);
    };
    it("keeps the live mic level in duplex mode", async () => { expect(await speakingLevel(true)).toBe(0.4); });
    it("still zeroes it in half-duplex mode", async () => { expect(await speakingLevel(false)).toBe(0); });
  });

  it("half-duplex still closes the mic on reply start and reopens it after the end, ignoring engine paused", async () => {
    const t = setupLocal();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    t.emit({ type: "tts-start" });
    t.emit({ type: "state", state: "paused" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.calls.filter(c => c.startsWith("listening"))).toEqual(["listening:false"]);
    t.emit({ type: "tts-end" });
    await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS);
    expect(t.calls.filter(c => c.startsWith("listening"))).toEqual(["listening:false", "listening:true"]);
    expect(t.c.getSnapshot().error).toBeNull();
  });
});
