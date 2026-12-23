import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LISTEN_NOTES_KEPT_NOTICE, LISTEN_TOGGLE_COALESCE_MS, SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread, type SegmentInterceptor } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

function setup(opts: { speak?: boolean; interceptor?: SegmentInterceptor } = {}) {
  let handler: (e: CallEvent) => void = () => {};
  const io: CallIo = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: vi.fn(async h => { handler = h; return () => {}; }),
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: opts.speak ?? false, mode: "queue" }, SEND_DELAY_MS, () => opts.interceptor);
  return { c, thread, emit: (e: CallEvent) => handler(e) };
}
const say = (t: ReturnType<typeof setup>, text: string) => { t.emit({ type: "segment", text }); };

describe("VoiceCallController just listen", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
  afterEach(() => vi.useRealTimers());

  it("ON buffers every segment in order and sends nothing, however long the pauses", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setListenOnly(true);
    say(t, "First thought.");
    vi.advanceTimersByTime(SEND_DELAY_MS * 10);
    say(t, "Second thought.");
    vi.advanceTimersByTime(SEND_DELAY_MS * 10);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    const s = t.c.getSnapshot();
    expect(s.listenOnly).toBe(true);
    expect(s.listenWords).toBe(4);
    expect(s.listenPreview).toBe("First thought. Second thought.");
    expect(s.pending).toBe("");
  });

  it("logs what toggled just listen as source on voice_listen_only", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const t = setup();
    await t.c.begin();
    t.c.toggleListenOnly("pill_button");
    vi.advanceTimersByTime(LISTEN_TOGGLE_COALESCE_MS + 100); // a second delivery inside the coalescing window is ignored; this is a deliberate second tap
    t.c.toggleListenOnly("shell_event");
    const events = info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith("voice_listen_only ")).map(l => JSON.parse(l.slice("voice_listen_only ".length)));
    expect(events).toMatchObject([{ on: true, source: "pill_button" }, { on: false, source: "shell_event" }]);
    info.mockRestore();
  });

  it("OFF sends the whole buffer as exactly one verbatim message and resumes normal turns", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setListenOnly(true);
    say(t, "um so first");
    say(t, "and then, uh, second");
    t.c.setListenOnly(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.thread.sendText).toHaveBeenCalledTimes(1);
    expect(t.thread.sendText).toHaveBeenCalledWith("um so first and then, uh, second");
    expect(t.c.getSnapshot().listenOnly).toBe(false);
    expect(t.c.getSnapshot().listenWords).toBe(0);
    say(t, "normal turn");
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS + 10);
    expect(t.thread.sendText).toHaveBeenCalledTimes(2);
    expect(t.thread.sendText).toHaveBeenLastCalledWith("normal turn");
  });

  it("OFF with an empty buffer sends nothing", async () => {
    const t = setup();
    await t.c.begin();
    t.c.toggleListenOnly();
    await vi.advanceTimersByTimeAsync(LISTEN_TOGGLE_COALESCE_MS + 100);
    t.c.toggleListenOnly();
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS * 5);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    expect(t.c.getSnapshot().listenOnly).toBe(false);
  });

  it("hanging up while ON submits nothing: the notes go to the composer draft instead", async () => {
    const t = setup();
    const draft: string[] = [];
    t.c.listenNotesSink = text => { draft.push(text); };
    await t.c.begin();
    t.c.setListenOnly(true);
    say(t, "do not lose this");
    await t.c.end();
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS * 10);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    expect(draft).toEqual(["do not lose this"]);
    expect(t.c.hasListenSession()).toBe(false);
    expect(t.c.getSnapshot().listenOnly).toBe(false);
  });

  it("hanging up while ON with no composer to hand the notes to keeps them, sends nothing and says so", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setListenOnly(true);
    say(t, "keep me");
    await t.c.end();
    expect(t.thread.sendText).not.toHaveBeenCalled();
    expect(t.c.hasListenSession()).toBe(true);
    expect(t.c.getSnapshot().notice).toBe(LISTEN_NOTES_KEPT_NOTICE);
  });

  it("muting while ON keeps the buffer", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setListenOnly(true);
    say(t, "before mute");
    t.c.toggleMute();
    expect(t.c.getSnapshot().listenOnly).toBe(true);
    expect(t.c.getSnapshot().listenWords).toBe(2);
    t.c.toggleMute();
    say(t, "after mute");
    t.c.setListenOnly(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.thread.sendText).toHaveBeenCalledWith("before mute after mute");
  });

  it("speech already waiting for the pause timer joins the buffer instead of being sent", async () => {
    const t = setup();
    await t.c.begin();
    say(t, "half said");
    t.c.setListenOnly(true);
    say(t, "and the rest");
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS * 3);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    t.c.setListenOnly(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.thread.sendText).toHaveBeenCalledWith("half said and the rest");
  });

  it("keeps the voice-call wrapper on the final message and notes it is a long dictation", async () => {
    const t = setup({ speak: true });
    await t.c.begin();
    t.c.setListenOnly(true);
    say(t, "a long ramble");
    t.c.setListenOnly(false);
    await vi.advanceTimersByTimeAsync(0);
    const sent = (t.thread.sendText as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(sent.startsWith("a long ramble\n\n<voice-call>")).toBe(true);
    expect(sent).toContain("long uninterrupted dictation");
    expect(sent.replace("This message is one long uninterrupted dictation, transcribed verbatim: answer it as a whole. ", "")).toBe("a long ramble" + VOICE_CALL_SUFFIX);
  });

  it("does nothing outside a call", () => {
    const t = setup();
    t.c.setListenOnly(true);
    expect(t.c.getSnapshot().listenOnly).toBeFalsy();
  });
});
