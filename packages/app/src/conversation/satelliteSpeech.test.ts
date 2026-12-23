import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOIN_GAP_MS, createSatelliteSpeech, type LocalSpeechOperation } from "./satelliteSpeech";
import type { SpeechEvent } from "./speechOutput";
import type { DeviceVoice } from "./deviceVoice";

class FakeAudio {
  static instances: FakeAudio[] = [];
  src = "";
  onplaying: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  playCalls: string[] = [];
  playError: Error | null = null;
  pause = vi.fn();
  removeAttribute = vi.fn((name: string) => { if (name === "src") this.src = ""; });
  constructor() { FakeAudio.instances.push(this); }
  play = vi.fn(async () => { if (this.playError) throw this.playError; this.playCalls.push(this.src); this.onplaying?.(); });
  finish() { this.onended?.(); }
}

const wav = (label: string) => btoa(label);
type Deferred = { op: LocalSpeechOperation; text?: string; reply?: string; seq?: number; resolve: (v: unknown) => void; reject: (e: unknown) => void };

function setup(opts: { auto?: boolean; status?: unknown; synthFail?: string; joinGaps?: boolean; playCallAudio?: (data: string) => Promise<void> } = {}) {
  FakeAudio.instances = [];
  const requests: Deferred[] = [];
  const events: SpeechEvent[] = [];
  const spoken: string[] = [];
  let urlCount = 0;
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => `blob:fake-${++urlCount}`), revokeObjectURL: vi.fn() }));
  const device: DeviceVoice & { fail?: Error } = {
    speak: vi.fn(async (text: string) => { if (device.fail) throw device.fail; spoken.push(text); }),
    stop: vi.fn(),
  };
  const request = vi.fn((op: LocalSpeechOperation, input?: { text?: string; reply?: string; seq?: number }) => {
    if (op === "synthesize" && opts.synthFail) return Promise.reject(new Error(`local_voice:${opts.synthFail}: nope`));
    if (op === "status" && opts.status !== undefined) return Promise.resolve(opts.status);
    if (op === "status") return Promise.resolve({ available: true, reason: null, voice: { id: "v", name: "V", attribution: "" } });
    if (op === "synthesize" && opts.auto) return Promise.resolve({ audio: wav(input!.text!), mime: "audio/wav" });
    if (op === "warm" || op === "release") return Promise.resolve({});
    return new Promise((resolve, reject) => requests.push({ op, text: input?.text, reply: input?.reply, seq: input?.seq, resolve, reject }));
  });
  const out = createSatelliteSpeech({ request, deviceVoice: device, playCallAudio: opts.playCallAudio, gapMs: opts.joinGaps ? undefined : 150, createAudio: () => new FakeAudio() as unknown as HTMLAudioElement });
  out.subscribe(e => { if (e.type !== "progress") events.push(e); }); // synthesis progress is covered in desktop/voiceCall.holdRelease.test.ts
  const synth = () => requests.filter(r => r.op === "synthesize");
  const flush = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); };
  return { out, request, requests, synth, events, spoken, device, flush, audio: () => FakeAudio.instances[0] };
}
const types = (events: SpeechEvent[]) => events.map(e => e.type);
const notices = (events: SpeechEvent[]) => events.filter(e => e.type === "notice");

describe("createSatelliteSpeech", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("plays host call audio natively and does not replay an interrupted chunk through another voice", async () => {
    const play = vi.fn(async (_data: string) => { throw new Error("call_audio_interrupted"); });
    const t = setup({ auto: true, playCallAudio: play });
    await t.out.speak("call-1-1", 0, "A first chunk.");
    await t.out.speak("call-1-1", 1, "A second chunk.");
    await t.out.finish("call-1-1");
    await t.flush(600);
    expect(play).toHaveBeenCalledExactlyOnceWith(wav("A first chunk."));
    expect(t.audio()).toBeUndefined();
    expect(t.device.speak).not.toHaveBeenCalled();
    expect(t.events.at(-1)).toEqual({ type: "end", utterance: "call-1-1", interrupted: true });
  });

  it("plays sentences strictly in order with a gap, prefetching at most two ahead, and emits loading/start/end once", async () => {
    const t = setup();
    for (let i = 0; i < 4; i++) await t.out.speak("u1", i, `Sentence ${i}.`);
    await t.out.finish("u1");
    await t.flush();
    expect(types(t.events)).toEqual(["loading"]);
    expect(t.synth().map(r => r.text)).toEqual(["Sentence 0.", "Sentence 1."]);
    // Answer out of order: sentence 1 first. Nothing plays before sentence 0 is ready.
    t.synth()[1].resolve({ audio: wav("one"), mime: "audio/wav" });
    await t.flush();
    expect(t.audio()?.play ?? null).toBeNull();
    expect(t.synth()).toHaveLength(2);
    t.synth()[0].resolve({ audio: wav("zero"), mime: "audio/wav" });
    await t.flush();
    expect(t.audio().playCalls).toEqual(["blob:fake-1"]);
    expect(types(t.events)).toEqual(["loading", "start"]);
    // Playing sentence 0 frees a slot only when it was "ahead" of playback: sentence 1 is ready (1 ahead) so 2 is requested.
    expect(t.synth().map(r => r.text)).toEqual(["Sentence 0.", "Sentence 1.", "Sentence 2."]);
    t.synth()[2].resolve({ audio: wav("two"), mime: "audio/wav" });
    await t.flush();
    expect(t.synth()).toHaveLength(3);
    t.audio().finish();
    await t.flush(149);
    expect(t.audio().play).toHaveBeenCalledTimes(1);
    await t.flush(1);
    expect(t.audio().play).toHaveBeenCalledTimes(2);
    expect(t.synth()).toHaveLength(4);
    t.synth()[3].resolve({ audio: wav("three"), mime: "audio/wav" });
    t.audio().finish(); await t.flush(150);
    t.audio().finish(); await t.flush(150);
    expect(t.audio().play).toHaveBeenCalledTimes(4);
    expect(types(t.events)).toEqual(["loading", "start"]);
    t.audio().finish();
    await t.flush();
    expect(t.events.filter(e => e.type === "end")).toEqual([{ type: "end", utterance: "u1", interrupted: false }]);
    expect(types(t.events).filter(x => x === "start")).toHaveLength(1);
    expect(notices(t.events)).toHaveLength(0);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });

  it("stop mid-playback cancels, ends once as interrupted, stops the device voice and ignores late responses", async () => {
    const t = setup();
    await t.out.speak("u1", 0, "One.");
    await t.out.speak("u1", 1, "Two.");
    await t.flush();
    t.synth()[0].resolve({ audio: wav("a"), mime: "audio/wav" });
    await t.flush();
    expect(t.audio().play).toHaveBeenCalledTimes(1);
    await t.out.stop();
    expect(t.audio().pause).toHaveBeenCalled();
    expect(t.device.stop).toHaveBeenCalled();
    expect(t.events.filter(e => e.type === "end")).toEqual([{ type: "end", utterance: "u1", interrupted: true }]);
    t.synth()[1].resolve({ audio: wav("b"), mime: "audio/wav" });
    t.audio().finish();
    await t.flush(500);
    expect(t.audio().play).toHaveBeenCalledTimes(1);
    expect(t.events.filter(e => e.type === "end")).toHaveLength(1);
    // Sentences the caller still had queued must not restart the stopped utterance.
    await t.out.speak("u1", 2, "Three.");
    await t.flush();
    expect(t.synth()).toHaveLength(2);
    await t.out.finish("u1");
  });

  it("a new utterance interrupts the previous one", async () => {
    const t = setup();
    await t.out.speak("a", 0, "One.");
    await t.out.speak("b", 0, "Two.");
    expect(t.events.map(e => e.type === "notice" ? "notice" : `${e.type}:${e.utterance}`)).toEqual(["loading:a", "end:a", "loading:b"]);
  });

  it.each([
    ["disabled", "local voice is off on your Mac"],
    ["not_set_up", "local voice isn't set up on your Mac"],
    ["no_voice", "local voice isn't set up on your Mac"],
  ])("host voice unavailable (%s) speaks everything with the device voice and emits exactly one device_voice notice", async (reason, text) => {
    const t = setup({ synthFail: reason });
    await t.out.speak("u1", 0, "One.");
    await t.out.speak("u1", 1, "Two.");
    await t.out.finish("u1");
    await t.flush();
    expect(t.spoken).toEqual(["One.", "Two."]);
    expect(t.request).not.toHaveBeenCalledWith("status");
    expect(notices(t.events)).toEqual([{ type: "notice", level: "info", code: "device_voice", message: `Using device voice: ${text}` }]);
    expect(types(t.events)).toEqual(["loading", "notice", "start", "end"]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('"code":"device_voice"'));
  });

  it("a synthesize rejection mid-utterance moves the rest to the device voice without repeating played sentences", async () => {
    const t = setup();
    for (let i = 0; i < 3; i++) await t.out.speak("u1", i, `S${i}.`);
    await t.out.finish("u1");
    await t.flush();
    t.synth()[0].resolve({ audio: wav("0"), mime: "audio/wav" });
    t.synth()[1].reject(new Error("local_voice:synth_failed: engine crashed"));
    await t.flush();
    expect(t.audio().play).toHaveBeenCalledTimes(1);
    expect(t.spoken).toEqual([]);
    t.audio().finish();
    await t.flush(150);
    expect(t.audio().play).toHaveBeenCalledTimes(1);
    expect(t.spoken).toEqual(["S1.", "S2."]);
    expect(notices(t.events)).toEqual([{ type: "notice", level: "info", code: "device_voice", message: "Using device voice: your Mac couldn't make the audio" }]);
    expect(t.events.filter(e => e.type === "end")).toHaveLength(1);
    expect(types(t.events).filter(x => x === "start")).toHaveLength(1);
  });

  it("an audio.play() rejection (autoplay blocked) falls back to the device voice for that sentence and the rest", async () => {
    const t = setup({ auto: true });
    await t.out.speak("u1", 0, "One.");
    await t.out.speak("u1", 1, "Two.");
    await t.out.finish("u1");
    await t.flush();
    const audio = t.audio();
    audio.playError = new DOMException("blocked", "NotAllowedError");
    await t.out.stop(); // fresh utterance below
    await t.out.speak("u2", 0, "Three.");
    await t.out.speak("u2", 1, "Four.");
    await t.out.finish("u2");
    await t.flush(500);
    expect(t.spoken).toEqual(["Three.", "Four."]);
    const n = notices(t.events);
    expect(n.filter(e => e.type === "notice" && e.code === "device_voice")).toHaveLength(1);
    expect(n.at(-1)).toMatchObject({ message: "Using device voice: this device blocked audio playback" });
    expect(t.events.filter(e => e.type === "end" && e.utterance === "u2")).toEqual([{ type: "end", utterance: "u2", interrupted: false }]);
  });

  it("if the device voice also fails the user gets an error notice and the utterance ends", async () => {
    const t = setup({ synthFail: "disabled" });
    t.device.fail = new Error("no voices installed");
    await t.out.speak("u1", 0, "One.");
    await t.out.finish("u1");
    await t.flush();
    expect(notices(t.events).map(e => e.type === "notice" && e.code)).toEqual(["device_voice", "no_voice_output"]);
    expect(notices(t.events).at(-1)).toMatchObject({ level: "error" });
    expect(t.events.filter(e => e.type === "end")).toEqual([{ type: "end", utterance: "u1", interrupted: false }]);
  });

  it("a failed host synthesis is loud: warn log, voice_satellite_fallback event and a visible notice", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const t = setup({ synthFail: "synth_failed" });
    await t.out.speak("u1", 0, "One.");
    await t.out.finish("u1");
    await t.flush();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('"code":"synthesize_failed"'));
    expect(info.mock.calls.some(c => String(c[0]).startsWith("voice_satellite_fallback"))).toBe(true);
    expect(notices(t.events)).toHaveLength(1);
    expect(t.spoken).toEqual(["One."]);
  });

  it("never asks the host for its status on the reply path", async () => {
    const t = setup({ auto: true });
    for (const id of ["a", "b"]) { await t.out.speak(id, 0, "Hi."); await t.out.finish(id); await t.flush(); t.audio().finish(); await t.flush(); }
    expect(t.request.mock.calls.filter(c => c[0] === "status")).toHaveLength(0);
    expect(t.request).toHaveBeenCalledWith("synthesize", { text: "Hi.", reply: "a", seq: 0 });
  });

  it("requests chunk 0 first and sends the reply id and seq, even when chunk 1 comes back first", async () => {
    const t = setup();
    await t.out.speak("u1", 0, "Hi.");
    await t.out.speak("u1", 1, "A much longer second chunk of the reply.");
    await t.flush();
    expect(t.synth().map(r => [r.reply, r.seq])).toEqual([["u1", 0], ["u1", 1]]);
    t.synth()[1].resolve({ audio: wav("one"), mime: "audio/wav" });
    await t.flush(500);
    expect(t.audio()?.playCalls ?? []).toEqual([]);
    t.synth()[0].resolve({ audio: wav("zero"), mime: "audio/wav" });
    await t.flush();
    expect(t.audio().playCalls).toHaveLength(1);
  });

  describe("holdPlayback", () => {
    it("starts synthesis at once but plays only after the hold is released", async () => {
      const t = setup({ auto: true });
      let release!: (go: boolean) => void;
      t.out.holdPlayback!("u1", new Promise<boolean>(r => { release = r; }));
      await t.out.speak("u1", 0, "Hi there.");
      await t.flush();
      expect(t.request).toHaveBeenCalledWith("synthesize", { text: "Hi there.", reply: "u1", seq: 0 });
      expect(t.audio()?.playCalls ?? []).toEqual([]);
      expect(types(t.events)).toEqual(["loading"]);
      release(true);
      await t.flush();
      expect(t.audio().playCalls).toHaveLength(1);
    });
    it("drops the utterance when the hold resolves false, and when it rejects", async () => {
      for (const settle of [(r: (g: boolean) => void) => r(false), null]) {
        const t = setup({ auto: true });
        let ok!: (go: boolean) => void; let bad!: (e: unknown) => void;
        t.out.holdPlayback!("u1", new Promise<boolean>((r, j) => { ok = r; bad = j; }));
        await t.out.speak("u1", 0, "Hi there.");
        if (settle) settle(ok); else bad(new Error("mic failed"));
        await t.flush();
        expect(t.audio()?.playCalls ?? []).toEqual([]);
        expect(t.events.filter(e => e.type === "end")).toEqual([{ type: "end", utterance: "u1", interrupted: true }]);
      }
    });
  });

  it("warm and release call the host; warm failure with an unavailable host is a visible notice, never a throw", async () => {
    const t = setup();
    await t.out.warm(); await t.out.release();
    expect(t.request).toHaveBeenCalledWith("warm");
    expect(t.request).toHaveBeenCalledWith("release");
    const bad = setup({ status: { available: false, reason: "not_set_up", voice: null } });
    bad.request.mockImplementationOnce(async () => { throw new Error("local_voice:not_set_up: nope"); });
    await bad.out.warm();
    expect(notices(bad.events)).toEqual([{ type: "notice", level: "info", code: "device_voice", message: "Using device voice: local voice isn't set up on your Mac" }]);
  });

  describe("pause between chunks by join kind", () => {
    it("counts time already spent waiting for the next chunk toward the natural pause", async () => {
      const t = setup({ auto: true, joinGaps: true });
      await t.out.speak("u1", 0, "First chunk here.");
      await t.flush();
      t.audio().finish();
      await t.flush(450);
      await t.out.speak("u1", 1, "Second chunk arrived late.");
      await t.flush();
      expect(t.audio().playCalls).toHaveLength(2);
    });
    it("uses 75 / 300 / 450 / 500 ms, defaulting to 300", () => {
      expect(JOIN_GAP_MS).toEqual({ clause: 75, sentence: 300, item: 450, paragraph: 500 });
    });
    it.each([["clause", 75], ["sentence", 300], ["item", 450], ["paragraph", 500], [undefined, 300]] as const)("join %s waits %i ms before the next chunk", async (join, gap) => {
      const t = setup({ auto: true, joinGaps: true });
      await t.out.speak("u1", 0, "First chunk here.");
      await t.out.speak("u1", 1, "Second chunk here.", join ? { join } : undefined);
      await t.out.finish("u1");
      await t.flush();
      expect(t.audio().playCalls).toHaveLength(1);
      t.audio().finish();
      await t.flush(gap - 1);
      expect(t.audio().playCalls).toHaveLength(1);
      await t.flush(1);
      expect(t.audio().playCalls).toHaveLength(2);
    });
    it("no pause is added before the first chunk, and a stop during the pause cancels the next chunk", async () => {
      const t = setup({ auto: true, joinGaps: true });
      await t.out.speak("u1", 0, "First chunk here.");
      await t.out.speak("u1", 1, "Second chunk here.", { join: "paragraph" });
      await t.flush();
      expect(t.audio().playCalls).toHaveLength(1);
      t.audio().finish();
      await t.flush(200);
      await t.out.stop();
      await t.flush(1000);
      expect(t.audio().playCalls).toHaveLength(1);
    });
    it("logs one voice_satellite_chunk line per played chunk with request, audio and gap timings", async () => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const t = setup({ auto: true, joinGaps: true });
      await t.out.speak("u1", 0, "First chunk here.", { textTs: Date.now() });
      await t.out.speak("u1", 1, "Second chunk here.", { join: "clause" });
      await t.out.finish("u1");
      await t.flush();
      t.audio().finish();
      await t.flush(75);
      t.audio().finish();
      await t.flush();
      const lines = info.mock.calls.map(c => String(c[0])).filter(l => l.startsWith("voice_satellite_chunk "));
      expect(lines).toHaveLength(2);
      const second = JSON.parse(lines[1].slice("voice_satellite_chunk ".length));
      expect(second).toMatchObject({ utterance: "u1", seq: 1, join: "clause", chars: 18, plannedGapMs: 75, gapBeforeMs: 75 });
      expect(JSON.parse(lines[0].slice("voice_satellite_chunk ".length))).toMatchObject({ seq: 0, plannedGapMs: 0 });
      info.mockRestore();
    });
  });
});
