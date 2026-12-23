import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIC_REOPEN_DELAY_MS, SEND_DELAY_MS, VoiceCallController, loadCallPrefs, loadCallSpeak, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { CallStage } from "./CallStage";
import { callPhase } from "./callPhase";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { SpeechEvent, SpeechOutput } from "../conversation/speechOutput";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

function fakeOutput(hold = false) {
  const listeners = new Set<(e: SpeechEvent) => void>();
  const log: string[] = [];
  const out: SpeechOutput & { emit(e: SpeechEvent): void } = {
    kind: "satellite",
    speak: vi.fn(async (u: string, seq: number, text: string) => { log.push(`speak:${seq}:${text}`); }),
    finish: vi.fn(async () => { log.push("finish"); }),
    stop: vi.fn(async () => { log.push("stop"); }),
    warm: vi.fn(async () => { log.push("warm"); }),
    release: vi.fn(async () => { log.push("release"); }),
    subscribe: l => { listeners.add(l); return () => { listeners.delete(l); }; },
    emit: e => listeners.forEach(l => l(e)),
  };
  if (hold) out.holdPlayback = vi.fn((_u: string, until: Promise<boolean>) => { log.push("hold"); void until.then(go => log.push(`released:${go}`)); });
  return { out, log };
}

function setup(opts: { speak?: boolean; pauseMicForPlayback?: boolean; hold?: boolean } = {}) {
  const { out, log } = fakeOutput(opts.hold);
  let handler: (e: CallEvent) => void = () => {};
  const io: CallIo = {
    pauseMicForPlayback: opts.pauseMicForPlayback,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    setListening: vi.fn(async (l: boolean) => { log.push(`listening:${l}`); }),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    speech: out,
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: opts.speak ?? loadCallSpeak(), mode: "queue", local: true });
  return { c, io, out, log, thread, emit: (e: CallEvent) => handler(e) };
}
type T = ReturnType<typeof setup>;
const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
const reply = (text: string) => ({ id: "a1", role: "assistant", text });
async function ask(t: T, existing: { id: string; role: string; text: string }[] = []) {
  t.c.observeThread({ busy: false, messages: existing });
  t.emit({ type: "segment", text: "hi" });
  await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
  t.c.observeThread({ busy: true, messages: [...existing, user] });
}

describe("satellite call speech", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it("hands the native mic off once for the whole reply and ignores stale speech-start events", async () => {
    const t = setup({ pauseMicForPlayback: true });
    await t.c.begin();
    await ask(t);
    t.io.duplex = true;
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>Here is the first sentence. Here is the second sentence.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log.filter(s => /^(listening|speak)/.test(s))).toEqual([
      "listening:false", "speak:0:Here is the first sentence.", "speak:1:Here is the second sentence.",
    ]);
    t.emit({ type: "speech-start" });
    expect(t.out.stop).not.toHaveBeenCalled();
    t.out.emit({ type: "end", utterance: "call-1-1", interrupted: false });
    await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS);
    expect(vi.mocked(t.io.setListening).mock.calls).toEqual([[false], [true]]);
  });

  it("starts the first chunk's synthesis before the mic pause resolves, and releases playback only after it", async () => {
    const t = setup({ pauseMicForPlayback: true, hold: true });
    let finishPause!: () => void;
    await t.c.begin();
    await ask(t);
    vi.mocked(t.io.setListening).mockImplementation(async (l: boolean) => { t.log.push(`listening:${l}`); if (!l) await new Promise<void>(r => { finishPause = r; }); });
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>Here is the first sentence. Here is the second sentence.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    const seen = t.log.filter(s => /^(listening|speak|hold|released)/.test(s));
    expect(seen).toEqual(["listening:false", "hold", "speak:0:Here is the first sentence.", "speak:1:Here is the second sentence."]);
    finishPause();
    await vi.advanceTimersByTimeAsync(400);
    expect(t.log.filter(s => s.startsWith("released"))).toEqual(["released:true"]);
  });

  it("plays the native reply after a mic onset is discarded by transcription", async () => {
    const t = setup({ pauseMicForPlayback: true });
    await t.c.begin();
    await ask(t);
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>Your reply is ready.</spoken>")] });
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.out.speak).not.toHaveBeenCalled();
    t.emit({ type: "segment-dropped" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log.filter(line => line.startsWith("speak:"))).toEqual(["speak:0:Your reply is ready."]);
  });

  it("speaks the new native reply when the next captured speech is sent", async () => {
    const t = setup({ pauseMicForPlayback: true });
    await t.c.begin();
    await ask(t);
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    const oldReply = reply("<spoken>This is the earlier reply.</spoken>");
    t.c.observeThread({ busy: false, messages: [user, oldReply] });
    t.emit({ type: "segment-end" });
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "segment", text: "I have another question." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenLastCalledWith(`I have another question.${VOICE_CALL_SUFFIX}`);
    const nextUser = { ...user, id: "u2", text: `I have another question.${VOICE_CALL_SUFFIX}` };
    const nextReply = { id: "a2", role: "assistant", text: "<spoken>This is the new reply.</spoken>" };
    t.c.observeThread({ busy: false, messages: [user, oldReply, nextUser, nextReply] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log.filter(line => line.startsWith("speak:"))).toEqual(["speak:0:This is the new reply."]);
  });

  it("speak defaults to on for satellites, is persisted on its own key, and never reads the legacy prefs", () => {
    expect(loadCallSpeak()).toBe(true);
    localStorage.setItem("freddai.voiceCall.prefs", JSON.stringify({ speak: false, mode: "queue" }));
    expect(loadCallSpeak()).toBe(true);
    expect(loadCallPrefs().speak).toBe(false);
    const t = setup();
    expect(t.c.getSnapshot()).toMatchObject({ speak: true, speakable: true });
    t.c.setSpeak(false);
    expect(localStorage.getItem("freddai.call.speak")).toBe("false");
    expect(loadCallSpeak()).toBe(false);
    expect(setup().c.getSnapshot().speak).toBe(false);
    t.c.setSpeak(true);
    expect(loadCallSpeak()).toBe(true);
  });

  it("passes the join kind and text timestamp to the satellite output (none for seq 0)", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>I fixed the failing test, and the rest passes now. Everything else looks good.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    const calls = vi.mocked(t.out.speak).mock.calls;
    expect(calls.map(c => [c[1], c[2], c[3]?.join])).toEqual([[0, "I fixed the failing test,", undefined], [1, "and the rest passes now.", "clause"], [2, "Everything else looks good.", "sentence"]]);
    expect(calls.every(c => typeof c[3]?.textTs === "number")).toBe(true);
  });

  it("warms at call start, streams sentences as the reply grows, finishes at turn end, and stops + releases at call end", async () => {
    const t = setup();
    await t.c.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.out.warm).toHaveBeenCalledTimes(1);
    await ask(t, [{ id: "old", role: "assistant", text: "<spoken>Old news.</spoken>" }]);
    expect(t.thread.sendText).toHaveBeenCalledWith(`hi${VOICE_CALL_SUFFIX}`);
    t.c.observeThread({ busy: true, messages: [{ id: "old", role: "assistant", text: "<spoken>Old news.</spoken>" }, user, reply("<spoken>All checks are green. Two files were chan")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log.filter(l => l.startsWith("speak"))).toEqual(["speak:0:All checks are green."]);
    expect(t.c.getSnapshot().speaking).toBe(true);
    t.c.observeThread({ busy: false, messages: [{ id: "old", role: "assistant", text: "<spoken>Old news.</spoken>" }, user, reply("<spoken>All checks are green. Two files were changed.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log.filter(l => /^(speak|finish|listening)/.test(l))).toEqual(["listening:false", "speak:0:All checks are green.", "speak:1:Two files were changed.", "finish"]);
    expect(t.io.speak).not.toHaveBeenCalled(); // no legacy speak-once path
    // Mic stays closed until the output says the audio ended.
    expect(t.io.setListening).not.toHaveBeenCalledWith(true);
    t.out.emit({ type: "start", utterance: "call-1-1" });
    t.out.emit({ type: "end", utterance: "call-1-1", interrupted: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(t.io.setListening).not.toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS);
    expect(t.io.setListening).toHaveBeenLastCalledWith(true);
    await t.c.end();
    expect(t.log.slice(-2)).toEqual(["stop", "release"]);
  });

  it("keeps the mic closed when an earlier reply ends while the next reply is already queued to speak", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    const first = reply("<spoken>First answer.</spoken>");
    t.c.observeThread({ busy: false, messages: [user, first] });
    await vi.advanceTimersByTimeAsync(0);
    t.out.emit({ type: "start", utterance: "call-1-1" });
    // A second question is answered while the first reply is still playing out.
    const user2 = { id: "u2", role: "user", text: `again${VOICE_CALL_SUFFIX}` };
    t.emit({ type: "segment", text: "again" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.c.observeThread({ busy: false, messages: [user, first, user2, { id: "a2", role: "assistant", text: "<spoken>Second answer.</spoken>" }] });
    await vi.advanceTimersByTimeAsync(0);
    t.out.emit({ type: "end", utterance: "call-1-1", interrupted: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(true);
    expect(t.io.setListening).not.toHaveBeenCalledWith(true);
    t.out.emit({ type: "start", utterance: "call-1-2" });
    t.out.emit({ type: "end", utterance: "call-1-2", interrupted: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(false);
    await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS);
    expect(t.io.setListening).toHaveBeenLastCalledWith(true);
  });

  it("ignores the transport's own tts events: only the SpeechOutput decides when speech ended", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three. Four five six.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(true);
    t.emit({ type: "tts-end" });
    expect(t.c.getSnapshot().speaking).toBe(true);
    t.out.emit({ type: "end", utterance: "call-1-1", interrupted: false });
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("toggling Speak off mid-reply stops speech, drops the rest and suppresses the voice suffix; on again restores it", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    await ask(t);
    expect(callPhase(t.c.getSnapshot(), true)).toBe("working");
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>One two three. Fo")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.c.getSnapshot().speaking).toBe(true);
    expect(callPhase(t.c.getSnapshot(), true)).toBe("speaking");
    t.c.setSpeak(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.out.stop).toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(callPhase(t.c.getSnapshot(), true)).toBe("responding");
    t.c.observeThread({ busy: false, messages: [user, reply("<spoken>One two three. Four five six. Seven eight nine.</spoken>")] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log.filter(l => l.startsWith("speak"))).toEqual(["speak:0:One two three."]);
    expect(callPhase(t.c.getSnapshot(), false)).toBe("listening");
    t.emit({ type: "segment", text: "again" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenLastCalledWith("again");
    t.c.setSpeak(true);
    t.emit({ type: "segment", text: "third" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenLastCalledWith(`third${VOICE_CALL_SUFFIX}`);
  });

  it("speak off from the start: no suffix, no warm, nothing spoken", async () => {
    localStorage.setItem("freddai.call.speak", "false");
    const t = setup();
    await t.c.begin();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.out.warm).not.toHaveBeenCalled();
    t.emit({ type: "segment", text: "hi" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenCalledWith("hi");
  });

  it("barge-in: new speech on a live mic stops the output", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: true, messages: [user, reply("<spoken>One two three. Fo")] });
    await vi.advanceTimersByTimeAsync(0);
    t.emit({ type: "speech-start" });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.out.stop).toHaveBeenCalled();
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("device_voice notices stay for the whole call; loading shows until the first audio; errors are sticky errors", async () => {
    const t = setup();
    await t.c.begin();
    t.out.emit({ type: "loading", utterance: "call-1-1" });
    expect(t.c.getSnapshot().voiceLoading).toBe(true);
    t.out.emit({ type: "notice", level: "info", code: "device_voice", message: "Using device voice: local voice is off on your Mac" });
    t.out.emit({ type: "start", utterance: "call-1-1" });
    expect(t.c.getSnapshot()).toMatchObject({ voiceLoading: false, voiceNotice: "Using device voice: local voice is off on your Mac" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.c.getSnapshot().voiceNotice).toContain("Using device voice");
    t.out.emit({ type: "notice", level: "error", code: "no_voice_output", message: "No voice output: nothing could speak" });
    expect(t.c.getSnapshot().error).toBe("No voice output: nothing could speak");
    await t.c.end();
    expect(t.c.getSnapshot().voiceNotice).toBeNull();
  });
});

describe("satellite call UI", () => {
  const Bar = ({ call, snapshot }: { call: VoiceCallController; snapshot: never }) => <CallStage variant="composer" call={call} snapshot={snapshot} agentBusy={false} onEnd={() => {}} onMinimise={() => {}} agentName="Claude" avatar={null} />;
  afterEach(cleanup);
  const snap = (over = {}) => ({ active: true, engine: "listening", error: null, pending: "", speaking: false, muted: false, speak: true, speakable: true, mode: "queue", startedAt: Date.now(), ...over }) as never;
  const call = () => ({ toggleMute: vi.fn(), retryFailed: vi.fn(), dismissError: vi.fn(), stopSpeaking: vi.fn(), setSpeak: vi.fn() }) as never as VoiceCallController & Record<"stopSpeaking" | "setSpeak", ReturnType<typeof vi.fn>>;

  it("the composer bar shows the Speak toggle only where speakable, with aria-pressed, plus the voice status line", () => {
    const c = call();
    const { rerender } = render(<Bar call={c} snapshot={snap({ voiceLoading: true, voiceNotice: "Using device voice: x" })} />);
    const toggle = screen.getByRole("button", { name: "Stop speaking replies" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Loading voice…")).toBeTruthy();
    rerender(<Bar call={c} snapshot={snap({ voiceNotice: "Using device voice: x" })} />);
    expect(screen.getByText("Using device voice: x")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop speaking replies" }));
    expect(c.setSpeak).toHaveBeenCalledWith(false);
    rerender(<Bar call={c} snapshot={snap({ speakable: false })} />);
    expect(screen.queryByRole("button", { name: "Stop speaking replies" })).toBeNull();
  });

  it("shows the Acknowledgement sound toggle next to Speak on the bar and the stage, only where speakable", () => {
    const c = Object.assign(call(), { setAckCue: vi.fn() });
    const { rerender } = render(<Bar call={c} snapshot={snap({ ackCue: true })} />);
    const toggle = screen.getByRole("button", { name: "Acknowledgement sound" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    expect(c.setAckCue).toHaveBeenCalledWith(false);
    rerender(<Bar call={c} snapshot={snap({ ackCue: false })} />);
    expect(screen.getByRole("button", { name: "Acknowledgement sound" }).getAttribute("aria-pressed")).toBe("false");
    rerender(<CallStage call={c} snapshot={snap()} agentBusy={false} onEnd={() => {}} onMinimise={() => {}} agentName="Claude" avatar={<span />} />);
    expect(screen.getByRole("button", { name: "Acknowledgement sound" })).toBeTruthy();
    rerender(<Bar call={c} snapshot={snap({ speakable: false })} />);
    expect(screen.queryByRole("button", { name: "Acknowledgement sound" })).toBeNull();
  });

  it("CallStage: toggle, sticky device-voice line, tap-to-interrupt only while speaking", () => {
    const c = call();
    const { rerender } = render(<CallStage call={c} snapshot={snap({ voiceNotice: "Using device voice: this device blocked audio playback" })} agentBusy={false} onEnd={() => {}} onMinimise={() => {}} agentName="Claude" avatar={<span />} />);
    expect(screen.getByText("Using device voice: this device blocked audio playback")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop speaking replies" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "Stop speaking" })).toBeNull();
    fireEvent.click(screen.getByRole("heading", { name: "Claude" }));
    expect(c.stopSpeaking).not.toHaveBeenCalled();
    rerender(<CallStage call={c} snapshot={snap({ speaking: true })} agentBusy={false} onEnd={() => {}} onMinimise={() => {}} agentName="Claude" avatar={<span />} />);
    fireEvent.click(screen.getByRole("heading", { name: "Claude" }));
    expect(c.stopSpeaking).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Stop speaking" })).toBeNull();
  });
});
