import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { noFocus, type CallFocus } from "../conversation/callFocus";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const focusOf = (id: string): CallFocus => ({ state: "thread", reason: null, threadId: id, threadTitle: `Title ${id}`, projectId: "p", projectName: "P", alsoVisible: [], surface: "mac-main" });

function setup(withGetter = true) {
  let handler: (e: CallEvent) => void = () => {};
  const io: CallIo = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
  };
  const state = { focus: focusOf("a") as CallFocus | null };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}), ...(withGetter ? { getFocus: () => state.focus } : {}) };
  const c = new VoiceCallController(io, () => thread, { speak: false, mode: "queue" });
  return { c, thread, state, emit: (e: CallEvent) => handler(e) };
}
const sent = (t: ReturnType<typeof setup>, n = 0) => vi.mocked(t.thread.sendText).mock.calls[n];

describe("call focus snapshot", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
  afterEach(() => vi.useRealTimers());

  it("focus switched before speech start: the snapshot is the new one", async () => {
    const t = setup(); await t.c.begin();
    t.state.focus = focusOf("b");
    t.emit({ type: "speech-start" });
    t.emit({ type: "segment", text: "Look at this one" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t)[2]?.focus).toMatchObject({ thread_id: "b", changed_to: null, surface: "mac-main" });
    expect(sent(t)[2]?.focus?.captured_at_ms).toBeGreaterThan(0);
  });

  it("focus switched during speech: top level is the speech-start target, changed_to the new one", async () => {
    const t = setup(); await t.c.begin();
    t.emit({ type: "speech-start" });
    expect(t.c.getSnapshot().focusLocked?.threadId).toBe("a");
    t.state.focus = focusOf("b");
    t.emit({ type: "segment", text: "Look at this one" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t)[2]?.focus).toMatchObject({ thread_id: "a", changed_to: { state: "thread", thread_id: "b", thread_title: "Title b" } });
    expect(t.c.getSnapshot().focusLocked).toBeNull();
  });

  it("two segments joined into one message keep the first snapshot", async () => {
    const t = setup(); await t.c.begin();
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "Fix this," });
    t.state.focus = focusOf("b");
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "and also that." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).toHaveBeenCalledTimes(1);
    expect(sent(t)[2]?.focus).toMatchObject({ thread_id: "a", changed_to: { thread_id: "b" } });
  });

  it("a second utterance gets a fresh snapshot", async () => {
    const t = setup(); await t.c.begin();
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "First one." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.state.focus = focusOf("b");
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "Second one." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t, 1)[2]?.focus).toMatchObject({ thread_id: "b", changed_to: null });
  });

  it("a segment with no speech-start locks at the first segment", async () => {
    const t = setup(); await t.c.begin();
    t.emit({ type: "segment", text: "No onset event." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t)[2]?.focus).toMatchObject({ thread_id: "a" });
  });

  it("hangup clears the lock", async () => {
    const t = setup(); await t.c.begin();
    t.emit({ type: "speech-start" });
    expect(t.c.getSnapshot().focusLocked).not.toBeNull();
    await t.c.end("user");
    expect(t.c.getSnapshot().focusLocked ?? null).toBeNull();
    expect(t.thread.sendText).not.toHaveBeenCalled();
  });

  it("no getter: sendText is called without focus", async () => {
    const t = setup(false); await t.c.begin();
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "Hello there." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t)).toEqual(["Hello there."]);
  });

  it("barge-in captures", async () => {
    const t = setup(); await t.c.begin();
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "tts-start" });
    t.emit({ type: "barge-in", state: "armed", mode: "voice_processing" });
    t.state.focus = focusOf("c");
    t.emit({ type: "barge-in", state: "triggered" });
    t.state.focus = focusOf("d");
    t.emit({ type: "segment", text: "Stop, this one.", bargeIn: true });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS + 100);
    const call = vi.mocked(t.thread.sendText).mock.calls[0];
    expect(call).toBeDefined();
    expect(call[2]?.focus).toMatchObject({ thread_id: "c" });
    expect(t.c.getSnapshot().focusLocked ?? null).toBeNull();
  });

  it("a getter that reports none still sends it (state none)", async () => {
    const t = setup(); t.state.focus = noFocus("home"); await t.c.begin();
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "Hello there." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t)[2]?.focus).toMatchObject({ state: "none", reason: "home" });
  });
});

describe("failed send keeps the snapshot", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
  afterEach(() => vi.useRealTimers());
  it("a retry carries the ORIGINAL speech-start focus, not the one on screen at retry time", async () => {
    const t = setup(); await t.c.begin();
    vi.mocked(t.thread.sendText).mockRejectedValueOnce(new Error("offline"));
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "Fix this one." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.c.getSnapshot().failed).toContain("Fix this one.");
    t.state.focus = focusOf("b");
    t.c.retryFailed();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.thread.sendText).toHaveBeenCalledTimes(2);
    expect(vi.mocked(t.thread.sendText).mock.calls[1]?.[2]?.focus).toMatchObject({ thread_id: "a", changed_to: { thread_id: "b" } });
  });
  it("the next fresh utterance after a delivered retry does not inherit it", async () => {
    const t = setup(); await t.c.begin();
    vi.mocked(t.thread.sendText).mockRejectedValueOnce(new Error("offline"));
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "First." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    t.c.retryFailed(); await vi.advanceTimersByTimeAsync(0);
    t.state.focus = focusOf("c");
    t.emit({ type: "speech-start" }); t.emit({ type: "segment", text: "Second." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(vi.mocked(t.thread.sendText).mock.calls[2]?.[2]?.focus).toMatchObject({ thread_id: "c", changed_to: null });
  });
});

describe("Mac Master Chief active window", () => {
  const native = vi.mocked(invoke);
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    native.mockReset().mockImplementation(async (_cmd, args: any) => args.action === "enable" ? args.grant : "one-shot");
  });
  afterEach(() => vi.useRealTimers());
  async function start(enabled = true) {
    const t = setup();
    t.thread.macCommander = true;
    await t.c.begin();
    if (enabled) await t.c.setWindowSharing(true);
    return t;
  }
  function speak(t: ReturnType<typeof setup>) {
    t.emit({ type: "speech-start" });
    t.emit({ type: "segment", text: "Read this one." });
  }
  const captures = () => native.mock.calls.filter(([name, args]) => name === "call_window" && (args as any).action === "capture");

  it("defaults off and never asks native for pixels without consent", async () => {
    const t = await start(false);
    speak(t);
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(captures()).toHaveLength(0);
    expect(sent(t)[2]?.focus?.window_token).toBeUndefined();
  });
  it("locks one handle with the first thread despite switching and joined speech", async () => {
    const t = await start();
    speak(t);
    t.state.focus = focusOf("b");
    speak(t);
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(captures()).toHaveLength(1);
    expect(sent(t)[2]?.focus).toMatchObject({ thread_id: "a", changed_to: { thread_id: "b" }, window_token: "one-shot",
      captured_at_ms: (captures()[0][1] as any).onset });
  });
  it("delivers speech on time, drops late results and doesn't reuse them outside Freddai", async () => {
    const t = await start();
    let resolve!: (s: string) => void;
    native.mockImplementationOnce(() => new Promise<string>(r => { resolve = r; }));
    speak(t);
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t)[2]?.focus?.window_token).toBeUndefined();
    t.state.focus = noFocus("app_inactive");
    speak(t);
    resolve("expired");
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t, 1)[2]?.focus).toMatchObject({ reason: "app_inactive", window_token: "one-shot" });
  });
  it("revokes during speech and on hangup", async () => {
    const t = await start();
    speak(t);
    t.c.setWindowSharing(false);
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(sent(t)[2]?.focus?.window_token).toBeUndefined();
    await t.c.setWindowSharing(true);
    await t.c.end();
    expect(t.c.getSnapshot().windowSharing?.enabled).toBe(false);
    expect(native).toHaveBeenCalledWith("call_window", expect.objectContaining({ action: "disable" }));
  });
  it("surfaces permission failure while sending the ordinary focus", async () => {
    const t = await start();
    native.mockRejectedValueOnce("Screen recording denied");
    speak(t);
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.c.getSnapshot().windowSharing?.notice).toContain("denied");
    expect(sent(t)[2]?.focus?.window_token).toBeUndefined();
    expect(sent(t)[2]?.focus?.thread_id).toBe("a");
  });
});
