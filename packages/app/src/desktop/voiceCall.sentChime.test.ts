/**
 * Phone "sent" chime: when the Mac acknowledges a finished voice turn (`confirmSent`), the native shell plays one short chime
 * (`io.playSentChime`) so the wait for the reply is not dead air. Exactly one cue per turn; never on a failed send; never held
 * against the reply path; every skip logged as `voice_sent_chime` with its reason.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SEND_DELAY_MS, VoiceCallController, type CallEvent, type CallIo, type CallThread } from "./voiceCall";
import { VOICE_CALL_SUFFIX } from "../conversation/voiceCallMarkup";
import type { LocalVoiceStatus } from "./localVoice";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const cue = vi.hoisted(() => ({ play: vi.fn(() => true), prime: vi.fn(), enabled: true }));
vi.mock("../conversation/ackCue", async importOriginal => ({
  ...(await importOriginal<typeof import("../conversation/ackCue")>()),
  playAckCue: cue.play, primeAckCue: cue.prime,
  loadAckCue: () => cue.enabled, saveAckCue: (on: boolean) => { cue.enabled = on; },
}));

const ready: LocalVoiceStatus = { enabled: true, setup: "ready", setupStep: null, setupError: null, voice: { id: "v", name: "Ada", attribution: "A" }, voices: [], engine: "ready", engineError: null };
const user = { id: "u1", role: "user", text: `hi${VOICE_CALL_SUFFIX}` };
const reply = (text: string) => ({ id: "a1", role: "assistant", text });
const SPOKEN = "<spoken>All checks are green now.</spoken>";

function setup(opts: { speak?: boolean; chime?: "native" | "never" | "reject" | "none"; sendFails?: boolean; local?: boolean } = {}) {
  let handler: (e: CallEvent) => void = () => {};
  const local = {
    status: vi.fn(async () => ready), warm: vi.fn(async () => {}),
    speak: vi.fn(async (_s: { seq: number; text: string }) => {}),
    finish: vi.fn(async () => {}), stop: vi.fn(async () => {}), release: vi.fn(async () => {}),
  };
  const io: CallIo = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }), ...(opts.local === false ? {} : { local }),
  };
  const chime = opts.chime ?? "native";
  if (chime === "native") io.playSentChime = vi.fn(async (_turn: string) => {});
  if (chime === "never") io.playSentChime = vi.fn(() => new Promise<void>(() => {}));
  if (chime === "reject") io.playSentChime = vi.fn(async (_turn: string) => { throw new Error("native shell gone"); });
  const thread: CallThread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => { if (opts.sendFails) throw new Error("relay down"); }) };
  const c = new VoiceCallController(io, () => thread, { speak: opts.speak ?? true, mode: "queue", local: opts.local !== false });
  const emit = (e: CallEvent) => handler(e);
  return { c, io, local, thread, emit };
}
type T = ReturnType<typeof setup>;

/** One spoken turn up to "sent": the segment goes out after the send delay. The transcript has not changed yet. */
async function say(t: T, text = "hi") {
  t.emit({ type: "segment", text });
  await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
}
const chimeFn = (t: T) => t.io.playSentChime as ReturnType<typeof vi.fn>;
type Info = { mock: { calls: unknown[][] } };
const chimeLines = (info: Info): Record<string, unknown>[] =>
  info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith("voice_sent_chime ")).map(l => JSON.parse(l.slice("voice_sent_chime ".length)));

describe("sent chime (phone)", () => {
  let info: Info;
  beforeEach(() => {
    vi.useFakeTimers(); localStorage.clear(); cue.play.mockClear(); cue.enabled = true;
    vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {});
    info = vi.spyOn(console, "info").mockImplementation(() => {}) as unknown as Info;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("chimes once on confirmation, before a delayed reply, and the native played event completes the log line", async () => {
    const t = setup();
    await t.c.begin();
    t.c.observeThread({ busy: false, messages: [] });
    await say(t);
    expect(chimeFn(t)).not.toHaveBeenCalled(); // sending alone is not an acknowledgement
    t.c.observeThread({ busy: true, messages: [user] });
    t.c.confirmSent("ob-1");
    expect(chimeFn(t)).toHaveBeenCalledTimes(1);
    const turn = chimeFn(t).mock.calls[0][0] as string;
    expect(typeof turn).toBe("string");
    expect(turn.length).toBeGreaterThan(0);
    // The reply only shows up seconds later: the chime came first, and nothing chimes again.
    t.emit({ type: "chime", state: "played", turn, route: "speaker", mode: "voice_processing", chimeMs: 180 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(t.local.speak).not.toHaveBeenCalled();
    t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.local.speak).toHaveBeenCalledTimes(1);
    expect(chimeFn(t)).toHaveBeenCalledTimes(1);
    const played = chimeLines(info).filter(l => l.played === true);
    expect(played).toHaveLength(1);
    expect(played[0]).toMatchObject({ turn, outboxId: "ob-1", route: "speaker", path: "voice_processing", chimeMs: 180, played: true });
    expect(chimeLines(info).some(l => l.skipped)).toBe(false);
  });

  it("logs native skip and failure reports with their reason", async () => {
    const t = setup();
    await t.c.begin();
    await say(t);
    t.c.confirmSent("ob-1");
    const turn = chimeFn(t).mock.calls[0][0] as string;
    t.emit({ type: "chime", state: "skipped", turn, reason: "call_not_active" });
    t.emit({ type: "chime", state: "failed", turn, error: "engine busy" });
    const lines = chimeLines(info);
    expect(lines).toContainEqual(expect.objectContaining({ played: false, skipped: "call_not_active" }));
    expect(lines).toContainEqual(expect.objectContaining({ played: false, skipped: "native_failed", error: "engine busy" }));
  });

  it("logs native_no_reply when the shell never answers the request", async () => {
    const t = setup({ chime: "never" });
    await t.c.begin();
    await say(t);
    t.c.confirmSent("ob-1");
    await vi.advanceTimersByTimeAsync(2500);
    expect(chimeLines(info)).toContainEqual(expect.objectContaining({ played: false, skipped: "native_no_reply" }));
  });

  it("logs play_failed (loudly) when the request itself rejects", async () => {
    const t = setup({ chime: "reject" });
    await t.c.begin();
    await say(t);
    t.c.confirmSent("ob-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(chimeLines(info)).toContainEqual(expect.objectContaining({ played: false, skipped: "play_failed", error: "native shell gone" }));
    expect(vi.mocked(console.error).mock.calls.some(c => String(c[0]).includes("play_failed"))).toBe(true);
  });

  it("no chime when the send fails: the failure indication shows, confirmSent is a no-op", async () => {
    const t = setup({ sendFails: true });
    await t.c.begin();
    await say(t);
    expect(t.c.getSnapshot().error).toContain("Could not send speech");
    t.c.confirmSent("ob-1");
    expect(chimeFn(t)).not.toHaveBeenCalled();
    expect(chimeLines(info)).toEqual([]);
  });

  it("no chime when the Mac never acknowledges (timeout): nothing is called, nothing is logged", async () => {
    const t = setup();
    await t.c.begin();
    t.c.observeThread({ busy: false, messages: [] });
    await say(t);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(chimeFn(t)).not.toHaveBeenCalled();
    expect(chimeLines(info)).toEqual([]);
  });

  it("a retry that later succeeds chimes exactly once (an earlier failed delivery never reaches confirmSent)", async () => {
    const t = setup();
    await t.c.begin();
    await say(t);
    // The component only calls confirmSent for an acknowledged, error-free delivery: first attempt failed (no call), the retry was acknowledged.
    t.c.confirmSent("ob-1");
    t.c.confirmSent("ob-1"); // the same acknowledgement observed again
    expect(chimeFn(t)).toHaveBeenCalledTimes(1);
    expect(chimeLines(info).filter(l => l.skipped === "duplicate")).toHaveLength(1);
  });

  it("no chime for a transcript without speech (nothing is sent), and none for a confirmation that belongs to no voice turn", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "segment", text: "..." });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    t.c.confirmSent("ob-typed"); // e.g. a typed message's outbox entry
    expect(chimeFn(t)).not.toHaveBeenCalled();
    expect(chimeLines(info)).toEqual([]);
  });

  it("Just listen: buffering sends and chimes nothing; the real Send then confirmation chimes once", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setListenOnly(true);
    t.emit({ type: "segment", text: "first thought" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS + 1000);
    t.emit({ type: "segment", text: "second thought" });
    await vi.advanceTimersByTimeAsync(SEND_DELAY_MS + 1000);
    expect(t.thread.sendText).not.toHaveBeenCalled();
    expect(chimeFn(t)).not.toHaveBeenCalled();
    t.c.setListenOnly(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.thread.sendText).toHaveBeenCalledTimes(1);
    expect(chimeFn(t)).not.toHaveBeenCalled(); // sent, not yet acknowledged
    t.c.confirmSent("ob-listen");
    expect(chimeFn(t)).toHaveBeenCalledTimes(1);
    expect(chimeFn(t).mock.calls[0][0]).toMatch(/^listen-/);
  });

  it("a fast reply: confirmation after the reply started is skipped as reply_already_starting, reply timing untouched", async () => {
    const t = setup();
    await t.c.begin();
    t.c.observeThread({ busy: false, messages: [] });
    await say(t);
    t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
    await vi.advanceTimersByTimeAsync(0);
    const speakAt = t.local.speak.mock.calls.length;
    t.c.confirmSent("ob-1");
    expect(chimeFn(t)).not.toHaveBeenCalled();
    expect(chimeLines(info)).toContainEqual(expect.objectContaining({ played: false, skipped: "reply_already_starting" }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.local.speak.mock.calls.length).toBe(speakAt);
  });

  it("the reply path never waits for the chime: a request that never resolves does not delay the first spoken chunk", async () => {
    const run = async (chime: "native" | "never") => {
      const t = setup({ chime });
      await t.c.begin();
      t.c.observeThread({ busy: false, messages: [] });
      await say(t);
      t.c.observeThread({ busy: true, messages: [user] });
      t.c.confirmSent("ob-1");
      await vi.advanceTimersByTimeAsync(1000);
      let at = -1;
      t.local.speak.mockImplementation(async () => { at = Date.now(); });
      const before = Date.now();
      t.c.observeThread({ busy: true, messages: [user, reply(SPOKEN)] });
      await vi.advanceTimersByTimeAsync(0);
      expect(chimeFn(t)).toHaveBeenCalledTimes(1);
      return at - before;
    };
    const normal = await run("native");
    const hung = await run("never");
    expect(normal).toBe(0);
    expect(hung).toBe(0);
  });

  it("TTS muted: skipped as muted", async () => {
    const t = setup({ speak: false, local: false });
    await t.c.begin();
    await say(t);
    t.c.confirmSent("ob-1");
    expect(chimeFn(t)).not.toHaveBeenCalled();
    expect(chimeLines(info)).toContainEqual(expect.objectContaining({ played: false, skipped: "muted" }));
  });

  it("the acknowledgement-sound setting off: skipped as setting_off", async () => {
    const t = setup();
    await t.c.begin();
    t.c.setAckCue(false);
    await say(t);
    t.c.confirmSent("ob-1");
    expect(chimeFn(t)).not.toHaveBeenCalled();
    expect(chimeLines(info)).toContainEqual(expect.objectContaining({ played: false, skipped: "setting_off" }));
  });

  it("dedupes: a second confirmation of the same outbox id is skipped as duplicate", async () => {
    const t = setup();
    await t.c.begin();
    await say(t);
    t.c.confirmSent("ob-1");
    t.c.confirmSent("ob-1");
    expect(chimeFn(t)).toHaveBeenCalledTimes(1);
    expect(chimeLines(info)).toContainEqual(expect.objectContaining({ played: false, skipped: "duplicate", outboxId: "ob-1" }));
  });

  it("call ended before the confirmation: skipped as call_ended", async () => {
    const t = setup();
    await t.c.begin();
    await say(t);
    await t.c.end("user");
    t.c.confirmSent("ob-1");
    expect(chimeFn(t)).not.toHaveBeenCalled();
    expect(chimeLines(info).some(l => l.skipped === "call_ended")).toBe(true);
  });

  it("with a native chime the WebKit acknowledgement cue is never played at segment end, and no voice_cue_trigger is logged", async () => {
    const t = setup();
    await t.c.begin();
    t.emit({ type: "state", state: "speech" }); t.emit({ type: "state", state: "transcribing" });
    t.emit({ type: "segment-end" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(cue.play).not.toHaveBeenCalled();
    expect(info.mock.calls.some(c => String(c[0]).startsWith("voice_cue_trigger"))).toBe(false);
  });

  it("without a native chime (desktop / web) the WebKit cue still plays and confirmSent does nothing", async () => {
    const t = setup({ chime: "none" });
    await t.c.begin();
    t.emit({ type: "segment-end" });
    expect(cue.play).toHaveBeenCalledTimes(1);
    await say(t);
    t.c.confirmSent("ob-1");
    expect(chimeLines(info)).toEqual([]);
  });
});
