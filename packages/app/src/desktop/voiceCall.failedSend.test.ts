/**
 * A failed send of call speech is never lost and never reordered: the failed text stays in the retry state (visible error,
 * Retry button) and goes out FIRST, in order, with the user's next speech/send. Exactly-once: a part leaves the retry state
 * only when its send resolved. No timer retries; Just listen never auto-sends it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { deliverCallText, type CallDelivery } from "./callDelivery";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const SENTENCE = "Yeah we don't need five simulators running at the same time, that should be shared, right?";
const SECOND = "See attached print screen.";
const THIRD = "And one more thing about the build.";

type Outcome = { error: string } | { gate: Promise<void> } | undefined;

/** `outcomes` are consumed one per host call: an error rejects, a gate holds the call open until released, undefined succeeds. */
function setup(outcomes: Outcome[], busy = true) {
  const host: string[] = [];
  const delivered: string[] = [];
  const invoke = async (prompt: string) => {
    host.push(prompt);
    const outcome = outcomes.shift();
    if (outcome && "error" in outcome) throw new Error(outcome.error);
    if (outcome && "gate" in outcome) await outcome.gate;
    delivered.push(prompt);
  };
  const io: CallIo = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: vi.fn(async () => () => {}),
  };
  const thread: CallThread = {
    isBusy: () => busy, stopTurn: vi.fn(async () => {}),
    sendText: (text: string) => deliverCallText({
      busy,
      steer: () => invoke(text),
      send: async () => { await invoke(text); return "queue" as CallDelivery; },
    }),
  };
  const c = new VoiceCallController(io, () => thread, { speak: false, mode: "interrupt" });
  const say = async (text: string) => { c.handle({ type: "segment", text } as CallEvent); await vi.advanceTimersByTimeAsync(SEND_DELAY_MS + 50); };
  const settle = () => vi.advanceTimersByTimeAsync(SEND_DELAY_MS + 50);
  return { c, host, delivered, say, settle };
}
const count = (delivered: string[], sentence: string) => delivered.filter(d => d.includes(sentence)).length;
const indexOfIn = (text: string, ...parts: string[]) => parts.map(p => text.indexOf(p));
const inOrder = (text: string, ...parts: string[]) => { const at = indexOfIn(text, ...parts); return at.every(i => i >= 0) && [...at].sort((a, b) => a - b).join() === at.join(); };

describe("voice call: failed send of speech", () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "info").mockImplementation(() => {}); vi.spyOn(console, "debug").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("a steer the host accepts while the thread is busy is delivered once, with no error and no retry state", async () => {
    const t = setup([undefined]);
    await t.c.begin();
    t.c.observeThread({ busy: true, messages: [] });
    await t.say(SENTENCE);
    expect(t.host).toHaveLength(1);
    expect(count(t.delivered, SENTENCE)).toBe(1);
    expect(t.c.getSnapshot().error).toBeNull();
    expect(t.c.getSnapshot().failed).toBe("");
  });

  it("keeps later speech in order behind the failed send: the next sentence delivers [failed, new] as one ordered send, each once", async () => {
    const t = setup([{ error: "Thread not found" }]);
    await t.c.begin();
    t.c.observeThread({ busy: true, messages: [] });
    await t.say(SENTENCE);
    expect(t.delivered).toHaveLength(0);
    expect(t.c.getSnapshot().failed).toContain(SENTENCE);
    await t.say(SECOND);
    expect(t.delivered).toHaveLength(1);
    expect(inOrder(t.delivered[0], SENTENCE, SECOND)).toBe(true);
    expect(count(t.delivered, SENTENCE)).toBe(1);
    expect(count(t.delivered, SECOND)).toBe(1);
    expect(t.c.getSnapshot().failed).toBe("");
    expect(t.c.getSnapshot().error).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("a genuine failure stays in the retry state, Retry delivers it exactly once, a second tap does not resend", async () => {
    const t = setup([{ error: "Thread not found" }]);
    await t.c.begin();
    t.c.observeThread({ busy: true, messages: [] });
    await t.say(SENTENCE);
    expect(t.delivered).toHaveLength(0);
    expect(t.c.getSnapshot().failed).toContain(SENTENCE);
    expect(t.c.getSnapshot().error).toContain("Thread not found");
    t.c.retryFailed();
    await t.settle();
    expect(count(t.delivered, SENTENCE)).toBe(1);
    expect(t.c.getSnapshot().failed).toBe("");
    t.c.retryFailed();
    await t.settle();
    expect(count(t.delivered, SENTENCE)).toBe(1);
  });

  it("when the automatic resend fails again, nothing is dropped or duplicated, the error stays, and Retry then delivers both once in order", async () => {
    const t = setup([{ error: "Thread not found" }, { error: "Still down" }]);
    await t.c.begin();
    t.c.observeThread({ busy: true, messages: [] });
    await t.say(SENTENCE);
    await t.say(SECOND);
    expect(t.delivered).toHaveLength(0);
    expect(t.host).toHaveLength(2);
    const failed = t.c.getSnapshot().failed ?? "";
    expect(inOrder(failed, SENTENCE, SECOND)).toBe(true);
    expect(failed.split(SENTENCE).length - 1).toBe(1);
    expect(failed.split(SECOND).length - 1).toBe(1);
    expect(t.c.getSnapshot().error).toContain("Still down");
    t.c.retryFailed();
    await t.settle();
    expect(t.delivered).toHaveLength(1);
    expect(inOrder(t.delivered[0], SENTENCE, SECOND)).toBe(true);
    expect(count(t.delivered, SENTENCE)).toBe(1);
    expect(count(t.delivered, SECOND)).toBe(1);
    expect(t.c.getSnapshot().failed).toBe("");
  });

  it("a Retry tap while an automatic resend is still in flight does not send anything twice", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const t = setup([{ error: "Thread not found" }, { gate }]);
    await t.c.begin();
    t.c.observeThread({ busy: true, messages: [] });
    await t.say(SENTENCE);
    await t.say(SECOND); // the automatic resend: held open at the host
    expect(t.host).toHaveLength(2);
    t.c.retryFailed();
    await t.settle();
    release();
    await t.settle();
    expect(count(t.delivered, SENTENCE)).toBe(1);
    expect(count(t.delivered, SECOND)).toBe(1);
    expect(t.host).toHaveLength(2);
    expect(t.c.getSnapshot().failed).toBe("");
  });

  it("a new sentence said while the automatic resend is in flight goes out after it, and the failed part is still sent once", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const t = setup([{ error: "Thread not found" }, { gate }]);
    await t.c.begin();
    t.c.observeThread({ busy: true, messages: [] });
    await t.say(SENTENCE);
    await t.say(SECOND);
    await t.say(THIRD);
    release();
    await t.settle();
    expect(t.delivered).toHaveLength(2);
    expect(inOrder(t.delivered[0], SENTENCE, SECOND)).toBe(true);
    expect(t.delivered[1]).toContain(THIRD);
    expect(count(t.delivered, SENTENCE)).toBe(1);
  });

  it("Just listen on: new speech does not auto-send the failed part; the explicit Send delivers it first, then the listen buffer, once", async () => {
    const t = setup([{ error: "Thread not found" }]);
    await t.c.begin();
    t.c.observeThread({ busy: true, messages: [] });
    await t.say(SENTENCE);
    expect(t.c.getSnapshot().failed).toContain(SENTENCE);
    t.c.setListenOnly(true, "test");
    await t.say(SECOND);
    await t.say(THIRD);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.host).toHaveLength(1); // only the original failed attempt
    expect(t.delivered).toHaveLength(0);
    expect(t.c.getSnapshot().failed).toContain(SENTENCE);
    t.c.setListenOnly(false, "test"); // explicit Send
    await t.settle();
    expect(t.delivered).toHaveLength(1);
    expect(inOrder(t.delivered[0], SENTENCE, SECOND, THIRD)).toBe(true);
    expect(count(t.delivered, SENTENCE)).toBe(1);
    expect(t.c.getSnapshot().failed).toBe("");
  });
});
