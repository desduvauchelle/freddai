import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIC_REOPEN_DELAY_MS, SEND_DELAY_MS, loadCallPrefs, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { LocalVoiceStatus } from "./localVoice";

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

  it("half-duplex event shows no warning and no notice", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "notice", kind: "half_duplex", message: "Echo cancellation isn't available" });
    expect(t.c.getSnapshot().notice).toBeFalsy();
    expect(JSON.stringify(t.c.getSnapshot())).not.toContain("cho cancellation");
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

  it("retains failed speech through later successful sends and allows explicit retry", async () => {
    const t = setup({ mode: "queue" });
    vi.mocked(t.thread.sendText).mockRejectedValueOnce(new Error("offline"));
    await t.c.begin();
    t.emit({ type: "segment", text: "keep this instruction" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.emit({ type: "segment", text: "later instruction" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.c.getSnapshot().failed).toBe("keep this instruction");
    expect(t.c.getSnapshot().error).toContain("offline");
    t.c.retryFailed();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.thread.sendText).toHaveBeenLastCalledWith("keep this instruction");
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
  function setupLocal(opts: { duplex?: boolean; local?: boolean; status?: object } = {}) {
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
    const c = new VoiceCallController(io, () => thread, { speak: false, mode: "queue", local: opts.local ?? true });
    return { c, io, local, thread, calls, emit: (e: CallEvent) => handler(e) };
  }
  const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
  async function ask(t: ReturnType<typeof setupLocal>, existing: { id: string; role: string; text: string }[] = []) {
    t.c.observeThread({ busy: false, messages: existing });
    t.emit({ type: "segment", text: "hi" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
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
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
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
    await vi.advanceTimersByTimeAsync(2999);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.thread.sendText).toHaveBeenCalledExactlyOnceWith("There is one thing that I want to" + VOICE_CALL_SUFFIX);
  });

  it("dispatches a finished thought at the normal deadline and speaks the available reply", async () => {
    const t = setupLocal({ duplex: true });
    await t.c.begin();
    t.emit({ type: "segment", text: "Summarize the launch plan." });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS - 1);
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
    t.emit({ type: "segment", text: "Keep going" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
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
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenLastCalledWith("Explain in detail");
    expect(t.c.getSnapshot().muted).toBe(false);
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
    expect(t.local.finish).not.toHaveBeenCalled();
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

  it("never speaks messages that existed before the call and sends nothing without a spoken block", async () => {
    const t = setupLocal();
    await t.c.begin();
    const old = [{ id: "u0", role: "user", text: `old${VOICE_CALL_SUFFIX}` }, { id: "a0", role: "assistant", text: "<spoken>Old news.</spoken>" }];
    await ask(t, old);
    t.c.observeThread({ busy: true, messages: [...old, user] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).not.toHaveBeenCalled();
    t.c.observeThread({ busy: false, messages: [...old, user, reply("A plain reply without the tag. It has sentences.")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).not.toHaveBeenCalled();
    expect(t.local.finish).not.toHaveBeenCalled();
  });

  it("does nothing local when local voice is disabled and keeps today's speak-at-end path", async () => {
    const t = setupLocal({ local: false });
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
});
