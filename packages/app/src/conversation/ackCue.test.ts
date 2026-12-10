import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/** A fresh module per test: the cue keeps one AudioContext for the life of the page. */
const load = async () => { vi.resetModules(); return await import("./ackCue"); };

type Node = { connect: ReturnType<typeof vi.fn>; [k: string]: unknown };
let contexts: FakeContext[] = [];
class FakeContext {
  state = "suspended"; currentTime = 10; destination = {};
  oscillators: { type: string; freqs: number[]; start: number; stop: number }[] = [];
  gains: { sets: [number, number][]; ramps: [number, number][]; exps: [number, number][] }[] = [];
  filters: { type: string; frequency: { value: number } }[] = [];
  resume = vi.fn(async () => { this.state = "running"; });
  constructor() { contexts.push(this); }
  createBiquadFilter() { const f = { type: "", frequency: { value: 0 }, connect: vi.fn() }; this.filters.push(f); return f; }
  createGain() {
    const g = { sets: [] as [number, number][], ramps: [] as [number, number][], exps: [] as [number, number][] };
    this.gains.push(g);
    return { gain: { setValueAtTime: (v: number, t: number) => g.sets.push([v, t]), linearRampToValueAtTime: (v: number, t: number) => g.ramps.push([v, t]), exponentialRampToValueAtTime: (v: number, t: number) => g.exps.push([v, t]) }, connect: vi.fn() } as Node;
  }
  createOscillator() {
    const o = { type: "", freqs: [] as number[], start: 0, stop: 0 };
    this.oscillators.push(o);
    return { set type(v: string) { o.type = v; }, frequency: { setValueAtTime: (f: number) => o.freqs.push(f) }, connect: vi.fn(), start: (t: number) => { o.start = t; }, stop: (t: number) => { o.stop = t; } };
  }
}

describe("ack cue", () => {
  beforeEach(() => { contexts = []; localStorage.clear(); vi.stubGlobal("AudioContext", FakeContext); vi.spyOn(console, "info").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("is on by default and persists the toggle under freddai.call.ackCue", async () => {
    const { ACK_CUE_KEY, loadAckCue, saveAckCue } = await load();
    expect(ACK_CUE_KEY).toBe("freddai.call.ackCue");
    expect(loadAckCue()).toBe(true);
    saveAckCue(false);
    expect(localStorage.getItem("freddai.call.ackCue")).toBe("false");
    expect(loadAckCue()).toBe(false);
    saveAckCue(true);
    expect(loadAckCue()).toBe(true);
  });

  it("plays two soft rising sine notes of about 300 ms with a gentle envelope, through one reused context", async () => {
    const { ACK_CUE_MS, playAckCue } = await load();
    expect(playAckCue()).toBe(true);
    expect(playAckCue()).toBe(true);
    expect(contexts).toHaveLength(1);
    const c = contexts[0];
    expect(c.oscillators).toHaveLength(4);
    const [first, second] = c.oscillators;
    expect(first.type).toBe("sine");
    expect(second.freqs[0]).toBeGreaterThan(first.freqs[0]);
    expect(second.freqs[0] / first.freqs[0]).toBeLessThan(1.4);
    const spanMs = (Math.max(first.stop, second.stop) - 0.02 - first.start) * 1000;
    expect(Math.abs(spanMs - ACK_CUE_MS)).toBeLessThanOrEqual(20);
    expect(ACK_CUE_MS).toBeGreaterThanOrEqual(280); expect(ACK_CUE_MS).toBeLessThanOrEqual(320);
    for (const g of c.gains) {
      expect(g.sets[0][0]).toBeLessThan(0.001); // starts silent: no harsh onset
      expect(g.ramps[0][0]).toBeGreaterThanOrEqual(0.06); expect(g.ramps[0][0]).toBeLessThanOrEqual(0.08);
      expect(g.ramps[0][1] - g.sets[0][1]).toBeGreaterThanOrEqual(0.02); // attack
      expect(g.exps[0][0]).toBeLessThan(0.001); // smooth release to silence
    }
    expect(c.filters[0]).toMatchObject({ type: "lowpass" });
  });

  it("resumes a suspended context on the call-start gesture", async () => {
    const { primeAckCue } = await load();
    primeAckCue();
    expect(contexts[0].resume).toHaveBeenCalled();
  });

  it("reports (does not throw) when WebAudio is unavailable", async () => {
    vi.stubGlobal("AudioContext", undefined);
    const { playAckCue } = await load();
    expect(playAckCue()).toBe(false);
    expect(console.warn).toHaveBeenCalledWith("voice_cue.unavailable");
  });
});
