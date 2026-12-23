import { describe, expect, it } from 'vitest';
import { CallEndpointer, ENDPOINT, type EndpointDecision } from './call-endpointer';

// Synthetic amplitude series for the hands-free call end-of-turn detector. Mirrors the cases in the offline
// Swift harness (CallEndpointer.swift is the twin; keep both in sync). Numbers only, no audio.
const TICK = 0.04;
const ROOM = 0.0003;
function rng(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; }
function builder(seed = 7) {
  const r = rng(seed), out: number[] = [];
  const between = (lo: number, hi: number) => lo + (hi - lo) * r();
  const ticks = (seconds: number) => Math.round(seconds / TICK);
  const api = {
    out,
    get seconds() { return out.length * TICK; },
    noise(level: number, seconds: number) { for (let i = 0; i < ticks(seconds); i++) out.push(level * between(0.7, 1.3)); return api; },
    /** Words of 0.15-0.3 s separated by 0.04-0.12 s dips down to the room level. */
    speech(peak: number, seconds: number, level = ROOM) {
      let left = ticks(seconds);
      while (left > 0) {
        const on = Math.min(left, ticks(between(0.15, 0.3)));
        for (let i = 0; i < on; i++) out.push(Math.max(peak * between(0.35, 1), level * between(0.7, 1.3)));
        left -= on;
        const off = Math.min(left, ticks(between(0.04, 0.12)));
        for (let i = 0; i < off; i++) out.push(level * between(0.7, 1.3));
        left -= off;
      }
      return api;
    },
    /** Room noise with short spikes (clicks, key taps): spike length and spacing drawn from the given ranges (seconds). */
    spikes(level: number, spike: number, length: [number, number], spacing: [number, number], seconds: number) {
      let left = ticks(seconds);
      while (left > 0) {
        const quiet = Math.min(left, ticks(between(...spacing)));
        for (let i = 0; i < quiet; i++) out.push(level * between(0.7, 1.3));
        left -= quiet;
        const loud = Math.min(left, Math.max(1, ticks(between(...length))));
        for (let i = 0; i < loud; i++) out.push(spike * between(0.8, 1.2));
        left -= loud;
      }
      return api;
    },
    steady(level: number, seconds: number) { for (let i = 0; i < ticks(seconds); i++) out.push(level * between(0.95, 1.05)); return api; },
  };
  return api;
}
type End = { time: number; reason: string; utteranceMs: number; recordingMs: number; clock: string };
type Run = { starts: number[]; ends: End[] };
/** Feeds the series; on every end of turn starts a new recording at once (the app restarts the recorder). */
function run(samples: number[]): Run {
  const e = new CallEndpointer(), out: Run = { starts: [], ends: [] };
  let t0 = 0;
  samples.forEach((a, i) => {
    const t = (i + 1) * TICK, d: EndpointDecision = e.tick(a, t - t0);
    if (d === 'speech-start') out.starts.push(t);
    else if (typeof d === 'object') {
      out.ends.push({ time: t, reason: d.endOfTurn, utteranceMs: Math.round(e.utteranceSeconds * 1000), recordingMs: Math.round(e.elapsedSeconds * 1000), clock: e.limitClock });
      e.reset(); t0 = t;
    }
  });
  return out;
}
const PEAKS = [0.0042, 0.006, 0.01, 0.015, 0.025];

describe('call endpointer', () => {
  describe('continuous speech is never cut mid-sentence', () => {
    for (const peak of PEAKS) it(`25 s at peak ${peak}: one turn, ends about 1.0 s after the speech`, () => {
      for (const seed of [1, 2, 3]) {
        const b = builder(seed).noise(ROOM, 2).speech(peak, 25), end = b.seconds;
        b.noise(ROOM, 3);
        const r = run(b.out);
        expect(r.starts, `seed ${seed}`).toHaveLength(1);
        expect(r.ends, `seed ${seed}`).toHaveLength(1);
        expect(r.ends[0].reason).toBe('silence');
        // the last word of a quiet speaker can fade under the threshold a little before the series ends
        expect(r.ends[0].time).toBeGreaterThanOrEqual(end + 0.7);
        expect(r.ends[0].time).toBeLessThanOrEqual(end + 1.4);
      }
    });
    it('a -12 dB level drop at 4 s is still one turn', () => {
      const b = builder().noise(ROOM, 2).speech(0.02, 4).speech(0.02 / 3.98, 21), end = b.seconds;
      b.noise(ROOM, 3);
      const r = run(b.out);
      expect(r.starts).toHaveLength(1); expect(r.ends).toHaveLength(1);
      expect(r.ends[0].reason).toBe('silence'); expect(r.ends[0].time).toBeGreaterThanOrEqual(end + 0.9);
    });
  });

  describe('the limit follows the open utterance, not the recording', () => {
    it('speech starting 16 s into an idle recording and lasting 7 s is one turn with no limit cut', () => {
      const b = builder().noise(ROOM, 16).speech(0.015, 7), end = b.seconds;
      b.noise(ROOM, 3);
      const r = run(b.out);
      expect(r.starts).toHaveLength(1); expect(r.starts[0]).toBeGreaterThanOrEqual(16);
      expect(r.ends).toHaveLength(1);
      expect(r.ends[0].reason).toBe('silence');
      expect(r.ends[0].time).toBeGreaterThanOrEqual(end);
    });
    it('speech starting a few readings before the 20 s mark is not cut by the idle limit', () => {
      const b = builder().noise(ROOM, 19.84).speech(0.015, 7), end = b.seconds;
      b.noise(ROOM, 3);
      const r = run(b.out);
      expect(r.ends.filter(e => e.reason === 'limit')).toEqual([]);
      expect(r.ends.at(-1)!.time).toBeGreaterThanOrEqual(end);
    });
    it('an idle recording still rolls at 20 s (clock idle_recording, no utterance)', () => {
      const r = run(builder().noise(ROOM, 25).out);
      expect(r.starts).toEqual([]);
      expect(r.ends[0].reason).toBe('limit'); expect(r.ends[0].time).toBeCloseTo(ENDPOINT.idleRecordingLimit, 1);
      expect(r.ends[0].clock).toBe('idle_recording'); expect(r.ends[0].utteranceMs).toBe(0);
    });
    it('an utterance longer than 120 s ends with limit, reporting utteranceMs and recordingMs', () => {
      const r = run(builder().noise(ROOM, 5).speech(0.02, 130).out);
      expect(r.ends[0].reason).toBe('limit');
      expect(r.ends[0].clock).toBe('utterance');
      expect(r.ends[0].utteranceMs).toBeGreaterThanOrEqual(120_000); expect(r.ends[0].utteranceMs).toBeLessThan(120_100);
      expect(r.ends[0].recordingMs - r.ends[0].utteranceMs).toBeGreaterThan(4_000); // the recording clock includes the idle lead-in
      expect(r.ends[0].recordingMs - r.ends[0].utteranceMs).toBeLessThan(7_000);
    });
  });

  describe('pauses inside a sentence', () => {
    for (const peak of [0.015, 0.025]) for (const pause of [0.4, 0.8]) it(`a ${pause} s pause at peak ${peak} stays one turn`, () => {
      const b = builder().noise(ROOM, 2).speech(peak, 3).noise(ROOM, pause).speech(peak, 3), end = b.seconds;
      b.noise(ROOM, 3);
      const r = run(b.out);
      expect(r.starts).toHaveLength(1); expect(r.ends).toHaveLength(1);
      expect(r.ends[0].time).toBeGreaterThanOrEqual(end + 0.9);
    });
    for (const peak of [0.015, 0.025]) for (const pause of [1.2, 2.0]) it(`a ${pause} s pause at peak ${peak} makes two turns; the second starts within 0.3 s of the speech resuming`, () => {
      const b = builder().noise(ROOM, 2).speech(peak, 3).noise(ROOM, pause); const resume = b.seconds;
      b.speech(peak, 3).noise(ROOM, 3);
      const r = run(b.out);
      expect(r.ends.filter(e => e.reason === 'silence')).toHaveLength(2);
      expect(r.starts).toHaveLength(2);
      expect(r.starts[1] - resume).toBeLessThanOrEqual(0.3);
    });
  });

  describe('clicks and key taps after speech do not hold the turn open', () => {
    for (const peak of [0.015, 0.025]) it(`isolated 40 ms clicks every 300-500 ms after speech ends: the turn still ends about 1.0 s after (peak ${peak})`, () => {
      for (const seed of [1, 2, 3, 4, 5]) {
        const b = builder(seed).noise(ROOM, 2).speech(peak, 4), end = b.seconds;
        b.spikes(ROOM, 0.05, [0.04, 0.04], [0.3, 0.5], 6);
        const r = run(b.out);
        expect(r.starts, `seed ${seed}`).toHaveLength(1);
        expect(r.ends[0].reason).toBe('silence');
        expect(r.ends[0].time - end, `seed ${seed}`).toBeGreaterThanOrEqual(0.9);
        expect(r.ends[0].time - end, `seed ${seed}`).toBeLessThanOrEqual(1.3);
      }
    });
    for (const spacing of [[0.1, 0.6], [0.2, 1.5]] as [number, number][]) it(`keyboard-like 40-80 ms bursts (spacing ${spacing.join('-')} s) after speech: the turn ends within 2 s`, () => {
      for (const seed of [1, 2, 3, 4, 5, 6]) {
        const b = builder(seed).noise(ROOM, 2).speech(0.02, 4), end = b.seconds;
        b.spikes(ROOM, 0.04, [0.04, 0.08], spacing, 8);
        const r = run(b.out);
        expect(r.starts, `seed ${seed}`).toHaveLength(1);
        expect(r.ends.length, `seed ${seed}`).toBeGreaterThanOrEqual(1);
        expect(r.ends[0].reason).toBe('silence');
        expect(r.ends[0].time - end, `seed ${seed}`).toBeLessThanOrEqual(2);
      }
    });
  });

  describe('room noise never starts a turn', () => {
    it('60 s of room noise with small fluctuations: zero speech starts', () => {
      for (const seed of [1, 2, 3]) expect(run(builder(seed).noise(ROOM, 60).out).starts).toEqual([]);
    });
    it('60 s of 0.001 room noise: zero speech starts', () => {
      expect(run(builder().noise(0.001, 60).out).starts).toEqual([]);
    });
    for (const fan of [0.006, 0.012]) it(`a steady fan at ${fan} after adaptation: zero speech starts`, () => {
      expect(run(builder().steady(fan, 40).out).starts).toEqual([]);
    });
  });

  describe('the floor does not follow the speaker', () => {
    it('after a turn ends in the middle of loud speech the floor is back at the pre-utterance floor', () => {
      const e = new CallEndpointer(); let t = 0;
      const b = builder().noise(ROOM, 2).speech(0.02, 8).noise(ROOM, 2).out;
      let ended = false;
      for (const a of b) {
        const d = e.tick(a, t += TICK);
        if (typeof d === 'object') { ended = true; break; }
      }
      expect(ended).toBe(true);
      const atStart = e.floorAtStart;
      expect(e.floor).toBeLessThanOrEqual(atStart * ENDPOINT.floorRiseCap + 1e-9);
      e.reset();
      expect(e.floor).toBeLessThanOrEqual(atStart * 1.5);
    });
    it('the voiced threshold stays at or below half the utterance peak', () => {
      const e = new CallEndpointer(); let t = 0;
      for (const a of builder().noise(ROOM, 2).speech(0.006, 15).out) {
        e.tick(a, t += TICK);
        if (e.open) expect(e.voicedThreshold).toBeLessThanOrEqual(Math.max(e.utterancePeak * ENDPOINT.voicedPeakCap, ENDPOINT.utteranceAbsoluteMinimum) + 1e-12);
      }
    });
  });
});
