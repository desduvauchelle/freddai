import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIC_REOPEN_DELAY_MS, PLAYBACK_STUCK_MS, SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { SpeechEvent, SpeechOutput } from "../conversation/speechOutput";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

/** Mirrors the real satellite output: `start` with the first audio, and `end` only once the utterance was finished AND all audio played. */
function setup() {
  const listeners = new Set<(e: SpeechEvent) => void>();
  const log: string[] = [];
  const emit = (e: SpeechEvent) => listeners.forEach(l => l(e));
  const out: SpeechOutput = {
    kind: "satellite",
    speak: vi.fn(async (u: string, seq: number, text: string) => { log.push(`speak:${seq}:${text}`); if (seq === 0) emit({ type: "start", utterance: u }); }),
    finish: vi.fn(async (u: string) => { log.push("finish"); setTimeout(() => emit({ type: "end", utterance: u, interrupted: false }), 500); }),
    stop: vi.fn(async () => {}), warm: vi.fn(async () => {}), release: vi.fn(async () => {}),
    subscribe: l => { listeners.add(l); return () => { listeners.delete(l); }; },
  };
  let handler: (e: CallEvent) => void = () => {};
  const io: CallIo = {
    pauseMicForPlayback: true,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}),
    setListening: vi.fn(async (l: boolean) => { log.push(`listening:${l}`); }),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
    speech: out,
  };
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
  const c = new VoiceCallController(io, () => thread, { speak: true, mode: "queue", local: true });
  return { c, io, out, log, thread, emit: (e: CallEvent) => handler(e) };
}
type T = ReturnType<typeof setup>;
const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
const reply = (text: string) => ({ id: "a1", role: "assistant", text });
const SPOKEN = "<spoken>All checks are green. Two files were changed.</spoken>";
async function ask(t: T) {
  t.c.observeThread({ busy: false, messages: [] });
  t.emit({ type: "segment", text: "hi" });
  await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
  t.c.observeThread({ busy: true, messages: [user] });
}
const micOn = (t: T) => vi.mocked(t.io.setListening).mock.calls.filter(c => c[0] === true).length;

describe("spoken block closed while the turn stays busy", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("plays only useful speech across a request and two corrections in the same busy turn", async () => {
    const t = setup();
    await t.c.begin();
    const messages: { id: string; role: string; text: string }[] = [];
    for (const [i, [input, answer]] of [
      ["Find the meeting.", "Tomorrow."],
      ["Use the London meeting.", "Friday."],
      ["Give me local time.", "At noon."],
    ].entries()) {
      t.emit({ type: "segment", text: input });
      await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
      expect(t.thread.sendText).toHaveBeenNthCalledWith(i + 1, input + VOICE_CALL_SUFFIX);
      messages.push({ id: `u${i}`, role: "user", text: input + VOICE_CALL_SUFFIX });
      t.c.observeThread({ busy: true, messages: [...messages] });
      const partial = { id: `a${i}`, role: "assistant", text: `<spoken>On it. ${answer} ` };
      t.c.observeThread({ busy: true, messages: [...messages, partial] });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.log.filter(s => s.startsWith("speak")).at(-1)).toBe(`speak:0:${answer}`);
      await vi.advanceTimersByTimeAsync(2000);
      messages.push({ ...partial, text: partial.text + "</spoken>" });
      t.c.observeThread({ busy: true, messages: [...messages] });
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(t.log.filter(s => s.startsWith("speak"))).toEqual(["speak:0:Tomorrow.", "speak:0:Friday.", "speak:0:At noon."]);
    expect(t.thread.sendText).toHaveBeenCalledTimes(3);
  });

  it("reopens the mic after the audio finishes while further written text streams (busy)", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
    await vi.advanceTimersByTimeAsync(0);
    t.c.observeThread({ busy: true, messages: [user, reply(`${SPOKEN}\n\nDetails go on and on`)] });
    await vi.advanceTimersByTimeAsync(5000);
    t.c.observeThread({ busy: true, messages: [user, reply(`${SPOKEN}\n\nDetails go on and on and on`)] });
    await vi.advanceTimersByTimeAsync(MIC_REOPEN_DELAY_MS + 1000);
    expect(micOn(t)).toBe(1);
    expect(t.c.getSnapshot().speaking).toBe(false);
  });

  it("reopens the mic after the audio finishes while the turn is busy with no further text", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(micOn(t)).toBe(1);
    expect(t.c.getSnapshot().speaking).toBe(false);
    // The turn finishing afterwards must not speak or finish anything twice.
    t.c.observeThread({ busy: false, messages: [user, reply(SPOKEN)] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.out.finish).toHaveBeenCalledTimes(1);
    expect(t.log.filter(s => s.startsWith("speak")).length).toBe(2);
  });

  it("speaks a second <spoken> block of the same busy turn normally, pausing the mic again", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(micOn(t)).toBe(1);
    const second = "<spoken>Now the deploy is running. It should take a minute.</spoken>";
    t.c.observeThread({ busy: true, messages: [user, reply(`${SPOKEN}\n\nWorking...\n\n${second}`)] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.log.filter(s => s.startsWith("speak"))).toEqual([
      "speak:0:All checks are green.", "speak:1:Two files were changed.", "speak:0:Now the deploy is running.", "speak:1:It should take a minute.",
    ]);
    expect(vi.mocked(t.io.setListening).mock.calls.map(c => c[0])).toEqual([false, true, false]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(micOn(t)).toBe(2);
    expect(t.out.finish).toHaveBeenCalledTimes(2);
  });

  const spoken = (t: T) => t.log.filter(s => s.startsWith("speak"));
  /** Streams `text` one character at a time while the turn is busy, then ends the turn. */
  const streamReply = async (t: T, text: string) => {
    for (let i = 1; i <= text.length; i++) t.c.observeThread({ busy: true, messages: [user, reply(text.slice(0, i))] });
    await vi.advanceTimersByTimeAsync(0);
    const whileBusy = spoken(t);
    t.c.observeThread({ busy: false, messages: [user, reply(text)] });
    await vi.advanceTimersByTimeAsync(5000);
    return whileBusy;
  };

  it("a spoken tag quoted in backticks in the detail is never read aloud and does not replace the real answer", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    const busy = await streamReply(t, `${SPOKEN}\n\nThe repo has an incremental \`<spoken>\` extractor. That interrupt is waiting for you.\n\n\`\`\`xml\n<spoken>Fenced sample text.</spoken>\n\`\`\`\n\nA stray <spo in the text, and one at the end <spo`);
    expect(busy).toEqual(["speak:0:All checks are green.", "speak:1:Two files were changed."]); // already handed over before the reply finished
    expect(spoken(t)).toEqual(busy);
    expect(t.out.finish).toHaveBeenCalledTimes(1);
    expect(new Set(vi.mocked(t.out.speak).mock.calls.map(c => c[0])).size).toBe(1);
  });

  it("a reply without a real tag stays silent while it streams, then reads its first two sentences once", async () => {
    const t = setup();
    await t.c.begin();
    await ask(t);
    const text = "The build is green now. The `<spoken>` tag was missing here. Third sentence.";
    expect(await streamReply(t, text)).toEqual([]);
    expect(spoken(t).join(" ")).toContain("The build is green now.");
    expect(spoken(t).join(" ")).not.toContain("Third");
    const count = spoken(t).length;
    t.c.observeThread({ busy: false, messages: [user, reply(text)] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(spoken(t).length).toBe(count);
    expect(t.out.finish).toHaveBeenCalledTimes(1);
  });

  it("watchdog: speaking with nothing queued or in flight logs voice_playback_stuck and reopens the mic", async () => {
    const t = setup();
    await t.c.begin();
    // A stale `start` for a call utterance that is not live leaves `speaking` on with nothing behind it.
    (t.c as unknown as { onSpeechEvent(e: SpeechEvent): void }).onSpeechEvent({ type: "start", utterance: "call-0-9" });
    expect(t.c.getSnapshot().speaking).toBe(true);
    await vi.advanceTimersByTimeAsync(PLAYBACK_STUCK_MS - 500);
    expect(t.c.getSnapshot().speaking).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.c.getSnapshot().speaking).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("voice_playback_stuck"));
    expect(micOn(t)).toBe(1);
  });
});
