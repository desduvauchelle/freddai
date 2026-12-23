/** Phone Standby Mode (opt-in): audio stays on the phone until "Hey Freddy" (native); one command is then transcribed and sent, and the call goes back to standby. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_DELAY_MS, VoiceCallController, loadCallStandby, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { callPhase } from "./callPhase";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

function setup(opts: { standby?: boolean; reject?: Error; arm?: boolean; rejectArm?: Error } = {}) {
  let handler: (e: CallEvent) => void = () => {};
  const order: string[] = [];
  const io: CallIo = {
    duplex: true, pauseMicForPlayback: true,
    start: vi.fn(async () => { order.push("start"); }), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    setStandby: vi.fn(async (on: boolean) => { order.push(`standby:${on}`); if (opts.reject) throw opts.reject; }),
    ...(opts.arm ? { armStandby: vi.fn(async (on: boolean) => { order.push(`arm:${on}`); if (opts.rejectArm) throw opts.rejectArm; }), resetStandby: vi.fn() } : {}),
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: false, mode: "queue" });
  return { c, io, thread, order, emit: (e: CallEvent) => handler(e) };
}
type T = ReturnType<typeof setup>;
const sent = (t: T) => vi.mocked(t.thread.sendText).mock.calls.map(c => c[0]);
/** What native does for one wake: the command arrives as recognized text (words after the wake phrase only; no audio), and native returns to standby. */
async function command(t: T, text: string) {
  t.emit({ type: "standby", state: "awake" });
  t.emit({ type: "standby", state: "waiting" });
  t.emit({ type: "standby-command", text });
  await vi.advanceTimersByTimeAsync(0);
}

describe("voice call: Standby Mode", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("is off by default: nothing is sent to native when the preference is unset", async () => {
    const t = setup();
    await t.c.begin();
    expect(loadCallStandby()).toBe(false);
    expect(t.c.getSnapshot()).toMatchObject({ standbyAvailable: true, standby: false, standbyState: null });
    expect(t.io.setStandby).not.toHaveBeenCalled();
  });

  it("toggling sends on/off to native and persists the choice", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    expect(t.io.setStandby).toHaveBeenLastCalledWith(true);
    expect(localStorage.getItem("freddai.call.standby")).toBe("true");
    expect(t.c.getSnapshot().standby).toBe(true);
    t.c.setStandby(false);
    expect(t.io.setStandby).toHaveBeenLastCalledWith(false);
    expect(localStorage.getItem("freddai.call.standby")).toBe("false");
    expect(t.c.getSnapshot()).toMatchObject({ standby: false, standbyState: null });
  });

  it("a saved 'on' preference with a transport that cannot arm refuses to start (never records first)", async () => {
    localStorage.setItem("freddai.call.standby", "true");
    const t = setup();
    expect(t.c.getSnapshot().standby).toBe(true);
    await t.c.begin();
    expect(t.io.start).not.toHaveBeenCalled();
    expect(t.io.setStandby).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().error).toContain("cannot arm Standby Mode");
  });

  it("a native rejection shows its message in the call and puts standby back off", async () => {
    const t = setup({ reject: new Error("Speech recognition permission is off") });
    await t.c.begin();
    t.c.setStandby(true);
    await vi.advanceTimersByTimeAsync(0);
    const s = t.c.getSnapshot();
    expect(s.error).toContain("Speech recognition permission is off");
    expect(s.standby).toBe(false);
    expect(localStorage.getItem("freddai.call.standby")).toBe("true"); // a transient rejection keeps the saved choice
  });

  it("native standby events drive the snapshot and the phase", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "standby", state: "waiting" });
    expect(t.c.getSnapshot().standbyState).toBe("waiting");
    expect(callPhase(t.c.getSnapshot(), false)).toBe("standby");
    t.emit({ type: "standby", state: "awake" });
    expect(t.c.getSnapshot().standbyState).toBe("awake");
    expect(callPhase(t.c.getSnapshot(), false)).toBe("listening");
    t.emit({ type: "standby", state: "suspended" });
    expect(t.c.getSnapshot().standbyState).toBe("suspended");
    t.emit({ type: "standby", state: "waiting" });
    t.c.toggleMute();
    expect(callPhase(t.c.getSnapshot(), false)).toBe("paused");
  });

  it("native failure (reason failed + error) shows the error and keeps the saved choice", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.emit({ type: "standby", state: "off", reason: "failed", error: "Speech recognition stopped" });
    const s = t.c.getSnapshot();
    expect(s.standby).toBe(false);
    expect(s.error).toContain("Speech recognition stopped");
    expect(localStorage.getItem("freddai.call.standby")).toBe("true");
  });

  it("native off with reason unavailable clears the saved choice", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.emit({ type: "standby", state: "off", reason: "unavailable", error: "Standby is not available on this audio route" });
    expect(t.c.getSnapshot().error).toContain("not available on this audio route");
    expect(localStorage.getItem("freddai.call.standby")).toBe("false");
  });

  it("saved on: arms BEFORE start and never sends standby on afterwards; saved off arms off", async () => {
    localStorage.setItem("freddai.call.standby", "true");
    const t = setup({ arm: true });
    await t.c.begin();
    expect(t.order).toEqual(["arm:true", "start"]);
    await t.c.end();
    localStorage.setItem("freddai.call.standby", "false");
    const u = setup({ arm: true });
    await u.c.begin();
    expect(u.order).toEqual(["arm:false", "start"]);
  });

  it("a rejected arm aborts the call start loudly and keeps the saved choice", async () => {
    localStorage.setItem("freddai.call.standby", "true");
    const t = setup({ arm: true, rejectArm: new Error("native could not arm") });
    await t.c.begin();
    expect(t.io.start).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().error).toContain("native could not arm");
    expect(localStorage.getItem("freddai.call.standby")).toBe("true");
  });

  it("held failure: error + mic-off text, muted UI, nothing resumes by itself, the mic tap resumes normal mode", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.emit({ type: "standby", state: "off", reason: "failed", error: "Speech recognition stopped", held: true });
    const s = t.c.getSnapshot();
    expect(s.error).toContain("Speech recognition stopped");
    expect(s.error).toContain("Mic is off — tap the mic to talk normally");
    expect(s).toMatchObject({ muted: true, standby: false });
    expect(callPhase(s, false)).toBe("error");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.io.setListening).not.toHaveBeenCalled();
    t.c.toggleMute();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.io.setListening).toHaveBeenCalledWith(true);
    expect(t.c.getSnapshot()).toMatchObject({ muted: false, error: null });
  });

  it("awake with reason repeat flags 'say it again'; live and other states clear it", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.emit({ type: "standby", state: "awake", reason: "repeat" });
    expect(t.c.getSnapshot()).toMatchObject({ standbyState: "awake", standbyRepeat: true });
    t.emit({ type: "standby", state: "awake", reason: "live" });
    expect(t.c.getSnapshot().standbyRepeat).toBe(false);
    t.emit({ type: "standby", state: "awake", reason: "repeat" });
    t.emit({ type: "standby", state: "waiting", reason: "command" });
    expect(t.c.getSnapshot().standbyRepeat).toBe(false);
  });

  it("off with reason user or hangup is silent and keeps the saved choice", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.emit({ type: "standby", state: "off", reason: "user" });
    expect(t.c.getSnapshot().error).toBeNull();
    expect(t.c.getSnapshot().standby).toBe(false);
    expect(localStorage.getItem("freddai.call.standby")).toBe("true");
  });

  it("a chime skipped for standby is not an error", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "chime", state: "skipped", reason: "standby" });
    expect(t.c.getSnapshot().error).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("a post-wake command has the wake phrase stripped and is sent immediately", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    await command(t, "Hey Freddy, what's on my calendar");
    expect(sent(t)).toEqual(["what's on my calendar"]);
  });

  it("a wake phrase with no command submits nothing", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    await command(t, "hey freddie.");
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS * 3);
    expect(sent(t)).toEqual([]);
    expect(t.c.getSnapshot().pending).toBe("");
  });

  it("repeated wakes are separate turns", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    await command(t, "Hey Freddy, first thing");
    await command(t, "Hey Freddy, second thing");
    await command(t, "Okay Freddy, third thing");
    expect(sent(t)).toEqual(["first thing", "second thing", "third thing"]);
  });

  it("while only 'waiting' arrives nothing is shown as hearing and nothing is submitted", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.emit({ type: "state", state: "listening" });
    t.emit({ type: "standby", state: "waiting" });
    t.emit({ type: "speech-start" });
    t.emit({ type: "state", state: "speech" });
    t.emit({ type: "state", state: "listening" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS * 5);
    expect(callPhase(t.c.getSnapshot(), false)).toBe("standby");
    expect(sent(t)).toEqual([]);
  });

  it("Standby and Just listen are mutually exclusive", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.c.setListenOnly(true);
    expect(t.c.getSnapshot()).toMatchObject({ listenOnly: true, standby: false });
    expect(t.io.setStandby).toHaveBeenLastCalledWith(false);
    expect(localStorage.getItem("freddai.call.standby")).toBe("false");
    t.c.setStandby(true);
    expect(t.c.getSnapshot()).toMatchObject({ listenOnly: false, standby: true });
    expect(t.io.setStandby).toHaveBeenLastCalledWith(true);
  });

  it("hanging up resets standby and sends nothing more to native", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setStandby(true);
    t.emit({ type: "standby", state: "waiting" });
    vi.mocked(t.io.setStandby!).mockClear();
    await t.c.end();
    expect(t.c.getSnapshot().standbyState).toBeNull();
    expect(t.io.setStandby).not.toHaveBeenCalled();
    t.emit({ type: "standby", state: "waiting" });
    expect(t.c.getSnapshot().standbyState).toBeNull();
  });

  it("regression: with standby off a plain segment still waits for the pause timer and keeps its words", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "segment", text: "Hey Freddy, what's up." });
    expect(sent(t)).toEqual([]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(sent(t)).toEqual(["Hey Freddy, what's up."]);
    expect(t.io.setStandby).not.toHaveBeenCalled();
  });

  it("a transport without standby support exposes no toggle and ignores setStandby", async () => {
    const t = setup();
    delete (t.io as { setStandby?: unknown }).setStandby;
    const c = new VoiceCallController({ ...t.io }, () => t.thread, { speak: false, mode: "queue" });
    await c.begin();
    c.setStandby(true);
    expect(c.getSnapshot()).toMatchObject({ standbyAvailable: false, standby: false });
  });
});
