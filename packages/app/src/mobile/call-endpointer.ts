/**
 * Decides when the user has stopped talking during a hands-free call (browser / webview fallback).
 *
 * Twin of `CallEndpointer.swift` in the iOS native-shell plugin: keep the constants in sync.
 * A fixed threshold never ends a turn in a noisy room, so the threshold tracks the room: a
 * minimum-statistics noise floor, a decaying speech peak and a burst filter so a click does not
 * keep the turn open. Amplitudes are linear (0..1); times are seconds.
 */
export const ENDPOINT = {
  smoothing: 0.08, subWindow: 0.25, historyCount: 6, minHistoryForFloor: 2, noiseBias: 1.5,
  initialFloor: 0.003, minFloor: 0.0003, maxFloor: 0.02,
  startMultiplier: 3, voicedMultiplier: 1.8, absoluteMinimum: 0.002, startReadings: 3,
  peakDecay: 3, peakFraction: 0.12, floorPeakCap: 0.4,
  // In-utterance floor (port of Tamias Duo's live floor): low percentile of the last liveWindow seconds,
  // rising at most liveRiseDbPerSec, so steady noise that starts mid-utterance is absorbed.
  liveWindow: 2.5, liveMinSpan: 1.25, livePercentile: 0.15, liveRiseDbPerSec: 6,
  // The percentile of an open utterance is already a low estimate of the room; no extra bias (speech dips would raise the floor).
  liveBias: 1,
  silence: 1.0, minRun: 0.2, bridge: 0.13, hardLimit: 20,
} as const;

export type EndpointReason = 'silence' | 'limit';
export type EndpointDecision = 'none' | 'speech-start' | { endOfTurn: EndpointReason };
export type EndpointPhase = 'idle' | 'speech' | 'trailing';

export class CallEndpointer {
  floor: number = ENDPOINT.initialFloor;
  floorAtStart: number = ENDPOINT.initialFloor;
  speechPeak = 0;
  /** Loudest reading of the open utterance (does not decay); caps how high the in-utterance floor may rise. */
  utterancePeak = 0;
  amplitude = 0;
  phase: EndpointPhase = 'idle';
  open = false;
  private elapsed = 0;
  private smoothed: number | null = null;
  private windowMin = Infinity;
  private windowTime = 0;
  private minima: number[] = [];
  private live: { dt: number; value: number }[] = [];
  private liveSpan = 0;
  private liveFloor = 0;
  private ignoreUntil = 0;
  private startRun = 0;
  private startRunMax = 0;
  private lastVoicedAt = 0;
  private runVoiced = 0;
  private gap = 0;
  private committed = false;

  get startThreshold() { return Math.max(this.floor * ENDPOINT.startMultiplier, ENDPOINT.absoluteMinimum); }
  get voicedThreshold() { return Math.max(this.floor * ENDPOINT.voicedMultiplier, ENDPOINT.absoluteMinimum, this.speechPeak * ENDPOINT.peakFraction); }
  get msSinceVoiced() { return this.open ? Math.round(Math.max(0, this.elapsed - this.lastVoicedAt) * 1000) : 0; }

  /** Starts a new recording; the learned floor is kept. `settle` seconds only feed the floor. */
  reset(settle = 0) {
    this.elapsed = 0; this.ignoreUntil = settle;
    this.startRun = 0; this.startRunMax = 0; this.open = false; this.phase = 'idle';
    this.speechPeak = 0; this.utterancePeak = 0; this.live = []; this.liveSpan = 0; this.liveFloor = 0; this.runVoiced = 0; this.gap = 0; this.committed = false; this.lastVoicedAt = 0;
    this.smoothed = null; this.windowMin = Infinity; this.windowTime = 0;
  }

  /**
   * `reading` is a linear amplitude, `elapsed` the seconds since the recording started.
   * `speechLike` (default true) is an extra condition on the reading, e.g. the 150 Hz high-pass check:
   * it gates speech start and voiced decisions but the floor still tracks the raw level.
   */
  tick(reading: number, elapsed: number, speechLike = true): EndpointDecision {
    const dt = Math.min(Math.max(elapsed - this.elapsed, 0.001), 0.25);
    this.elapsed = elapsed; this.amplitude = reading;
    this.trackFloor(reading, dt);
    this.speechPeak *= Math.exp(-dt / ENDPOINT.peakDecay);

    if (!this.open) {
      if (elapsed < this.ignoreUntil || this.minima.length < ENDPOINT.minHistoryForFloor) { this.startRun = 0; return this.limit(elapsed); }
      if (speechLike && reading >= this.startThreshold) { this.startRun++; this.startRunMax = Math.max(this.startRunMax, reading); }
      else { this.startRun = 0; this.startRunMax = 0; }
      if (this.startRun >= ENDPOINT.startReadings) {
        this.open = true; this.phase = 'speech'; this.floorAtStart = this.floor;
        this.speechPeak = this.startRunMax; this.utterancePeak = this.startRunMax; this.live = []; this.liveSpan = 0; this.liveFloor = this.floor; this.startRun = 0; this.startRunMax = 0;
        this.lastVoicedAt = elapsed; this.runVoiced = ENDPOINT.minRun; this.gap = 0; this.committed = true;
        return 'speech-start';
      }
      return this.limit(elapsed);
    }

    if (speechLike && reading >= this.voicedThreshold) {
      if (this.gap > ENDPOINT.bridge) { this.runVoiced = 0; this.committed = false; }
      this.gap = 0; this.runVoiced += dt;
      if (this.runVoiced >= ENDPOINT.minRun) this.committed = true;
      if (this.committed) { this.lastVoicedAt = elapsed; this.speechPeak = Math.max(this.speechPeak, reading); this.utterancePeak = Math.max(this.utterancePeak, reading); }
    } else {
      this.gap += dt;
      if (this.gap > ENDPOINT.bridge) { this.runVoiced = 0; this.committed = false; }
    }
    this.phase = this.committed && this.gap === 0 ? 'speech' : 'trailing';
    if (elapsed - this.lastVoicedAt >= ENDPOINT.silence) return { endOfTurn: 'silence' };
    return this.limit(elapsed);
  }

  private limit(elapsed: number): EndpointDecision { return elapsed >= ENDPOINT.hardLimit ? { endOfTurn: 'limit' } : 'none'; }

  private trackFloor(reading: number, dt: number) {
    const alpha = 1 - Math.exp(-dt / ENDPOINT.smoothing);
    const value = this.smoothed === null ? reading : this.smoothed + alpha * (reading - this.smoothed);
    this.smoothed = value;
    this.windowMin = Math.min(this.windowMin, value); this.windowTime += dt;
    if (this.windowTime >= ENDPOINT.subWindow) {
      this.minima.push(this.windowMin); if (this.minima.length > ENDPOINT.historyCount) this.minima.shift();
      this.windowMin = Infinity; this.windowTime = 0;
    }
    if (this.minima.length < ENDPOINT.minHistoryForFloor) return;
    const estimate = Math.min(Math.max(Math.min(...this.minima) * ENDPOINT.noiseBias, ENDPOINT.minFloor), ENDPOINT.maxFloor);
    if (!this.open) { this.floor = estimate; return; }
    // Open utterance, fast path: noise that starts after the voice (the decaying peak is the only cap).
    const fast = Math.max(this.floorAtStart, Math.min(estimate, this.speechPeak * ENDPOINT.floorPeakCap));
    // Slow path: low percentile of the last 2.5 s, rising at a bounded rate, so steady noise that began
    // mid-utterance (and keeps the speech peak alive) is still absorbed.
    this.live.push({ dt, value }); this.liveSpan += dt;
    while (this.live.length > 1 && this.liveSpan - this.live[0].dt >= ENDPOINT.liveWindow) this.liveSpan -= this.live.shift()!.dt;
    if (this.liveSpan >= ENDPOINT.liveMinSpan) {
      const sorted = this.live.map(entry => entry.value).sort((a, b) => a - b);
      const low = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ENDPOINT.livePercentile))];
      const target = Math.min(Math.max(low * ENDPOINT.liveBias, this.floorAtStart), ENDPOINT.maxFloor, Math.max(this.utterancePeak * ENDPOINT.floorPeakCap, this.floorAtStart));
      this.liveFloor = target <= this.liveFloor ? target : Math.min(target, this.liveFloor * Math.pow(10, ENDPOINT.liveRiseDbPerSec * dt / 20));
    }
    this.floor = Math.max(fast, this.liveFloor);
  }
}
