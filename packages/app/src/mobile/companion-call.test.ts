import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { companionCallIo } from './companion-call';
import { VoiceCallController, type CallEvent } from '../desktop/voiceCall';
import type { CompanionClient } from './companion';
const native = vi.hoisted(() => ({ supported: true, handler: (_event: unknown) => {}, unregister: vi.fn(), invoke: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke, addPluginListener: vi.fn(async (_plugin, _event, handler) => { native.handler = handler; return { unregister: native.unregister }; }) }));
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => native.supported, discardFiles: vi.fn() }));
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
function setup() {
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(async () => ({ text: 'Hello from the phone' })) } as unknown as CompanionClient;
  return { client, io: companionCallIo(client) };
}
beforeEach(() => { native.supported = true; vi.clearAllMocks(); localStorage.clear(); });
describe('companion call transport', () => {
  it('tags explicit mic requests and suppresses recordings after a failed unmute', async () => {
    const { client, io } = setup();
    const off = await io.listen(() => {});
    await io.start();
    await io.setListening(false, 3);
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'pause', text: '3' });
    native.invoke.mockRejectedValueOnce(new Error('route unavailable'));
    await expect(io.setListening(true, 4)).rejects.toThrow('route unavailable');
    native.handler({ type: 'recording', path: 'blocked.m4a' });
    await flush();
    expect(client.transcribe).not.toHaveBeenCalled();
    await io.setListening(false, 5, true);
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'releaseMute', text: '5' });
    await io.stop();
    off();
  });

  it('tells the Mac once when the call starts, without waiting for it', async () => {
    const { io, client } = setup();
    let release: () => void = () => {};
    (client as { callPrewarm?: () => Promise<void> }).callPrewarm = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const off = await io.listen(() => {});
    await io.start();
    expect(client.callPrewarm).toHaveBeenCalledTimes(1);
    await io.setListening(false); await io.setListening(true);
    expect(client.callPrewarm).toHaveBeenCalledTimes(1);
    release(); off(); await io.stop();
  });
  it('logs a failed call-start prewarm by name and still starts the call', async () => {
    const { io, client } = setup();
    (client as { callPrewarm?: () => Promise<void> }).callPrewarm = vi.fn(async () => { throw new Error('relay down'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const off = await io.listen(() => {});
    await expect(io.start()).resolves.toBeUndefined();
    await flush();
    expect(info.mock.calls.some(c => String(c[0]).startsWith('companion.call.prewarm_failed') && String(c[0]).includes('relay down'))).toBe(true);
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'start', text: null });
    warn.mockRestore(); info.mockRestore(); off(); await io.stop();
  });
  it('keeps native endpoint detection while handing the microphone off for reply playback', () => {
    expect(setup().io).toMatchObject({ duplex: true, pauseMicForPlayback: true });
  });
  it('keeps native capture and transcription alive when Freddai becomes hidden', async () => {
    const { io, client } = setup();
    const events: CallEvent[] = [];
    const off = await io.listen(event => events.push(event));
    await io.start();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      native.handler({ type: 'recording', path: '/tmp/background.m4a' });
      await flush();
      expect(client.transcribe).toHaveBeenCalledWith({ path: '/tmp/background.m4a' }, undefined, { gate: true });
      expect(events).toContainEqual({ type: 'segment', text: 'Hello from the phone' });
      expect(native.invoke).not.toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'stop', text: null });
    } finally {
      visibility.mockRestore();
      off();
      await io.stop();
    }
  });
  it('reports a transcription that produced no text as segment-dropped, so a deferred Send can settle', async () => {
    const { io, client } = setup(); const events: CallEvent[] = [];
    (client.transcribe as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ text: '  ' });
    const off = await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'recording', path: '/tmp/empty.m4a' }); await flush();
    expect(events.map(e => e.type)).toEqual(expect.arrayContaining(['segment-end', 'segment-dropped']));
    expect(events.some(e => e.type === 'segment')).toBe(false);
    off(); await io.stop();
  });
  it('voice barge-in: a bargeIn recording yields segment-end / segment tagged bargeIn, and an empty or failed transcript yields a tagged segment-dropped', async () => {
    const { io, client } = setup(); const events: CallEvent[] = [];
    const off = await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'recording', path: '/tmp/barge.m4a', bargeIn: true, msSinceVoiced: 700 }); await flush();
    expect(events).toContainEqual({ type: 'segment-end', msSinceVoiced: 700, bargeIn: true });
    expect(events).toContainEqual({ type: 'segment', text: 'Hello from the phone', bargeIn: true, turnComplete: undefined });
    events.length = 0;
    (client.transcribe as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ text: ' ' });
    native.handler({ type: 'recording', path: '/tmp/barge-empty.m4a', bargeIn: true }); await flush();
    expect(events).toContainEqual({ type: 'segment-dropped', bargeIn: true });
    events.length = 0;
    (client.transcribe as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('mac unreachable'));
    native.handler({ type: 'recording', path: '/tmp/barge-fail.m4a', bargeIn: true }); await flush();
    expect(events).toContainEqual({ type: 'segment-dropped', bargeIn: true });
    expect(events.some(e => e.type === 'state' && e.state === 'error')).toBe(true);
    events.length = 0;
    native.handler({ type: 'recording', path: '/tmp/normal.m4a' }); await flush();
    expect(events.find(e => e.type === 'segment-end')).not.toHaveProperty('bargeIn');
    expect(events.find(e => e.type === 'segment')).not.toHaveProperty('bargeIn');
    off(); await io.stop();
  });
  it('voice barge-in: native barge-in events reach the controller, and bargeInResume invokes the native action', async () => {
    const { io } = setup(); const events: CallEvent[] = [];
    const off = await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'barge-in', state: 'armed', mode: 'voice_processing', route: 'speaker' });
    native.handler({ type: 'barge-in', state: 'triggered', level: 0.2 });
    expect(events).toEqual([{ type: 'barge-in', state: 'armed', mode: 'voice_processing', route: 'speaker' }, { type: 'barge-in', state: 'triggered', level: 0.2 }]);
    await io.bargeInResume!('false_alarm');
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'bargeInResume', text: 'false_alarm' });
    off(); await io.stop();
  });
  it('transcribes native utterances on the Mac and forwards segments', async () => {
    const { io, client } = setup(); const events: CallEvent[] = [];
    const off = await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'recording', path: '/tmp/utterance.m4a' }); await flush();
    expect(client.transcribe).toHaveBeenCalledWith({ path: '/tmp/utterance.m4a' }, undefined, { gate: true });
    expect(events).toContainEqual({ type: 'segment', text: 'Hello from the phone' });
    await io.setListening(false); await io.speak('Hello'); await io.stopSpeaking(); await io.stop(); off();
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'pause', text: null });
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'speak', text: 'Hello' });
    expect(native.unregister).toHaveBeenCalled();
  });
  it('discards native recordings while paused and transcribes again after resuming', async () => {
    const { io, client } = setup();
    const events: CallEvent[] = [];
    const off = await io.listen(event => events.push(event));
    await io.start();
    await io.setListening(false);
    native.handler({ type: 'recording', path: '/tmp/during-pause.m4a' });
    await flush();
    expect(client.transcribe).not.toHaveBeenCalled();
    expect(events).toEqual([]);

    await io.setListening(true);
    expect(native.invoke).toHaveBeenLastCalledWith('plugin:native-shell|call_control', { action: 'resume', text: null });
    native.handler({ type: 'recording', path: '/tmp/after-resume.m4a' });
    await flush();
    expect(client.transcribe).toHaveBeenCalledExactlyOnceWith({ path: '/tmp/after-resume.m4a' }, undefined, { gate: true });
    expect(events).toContainEqual({ type: 'segment', text: 'Hello from the phone' });
    await io.stop(); off();
  });
  it('sends native resume even when JS already believes it is listening (the shell was interrupted behind its back)', async () => {
    const { io } = setup();
    await io.listen(() => {}); await io.start();
    native.invoke.mockClear();
    await io.setListening(true);
    expect(native.invoke).toHaveBeenCalledExactlyOnceWith('plugin:native-shell|call_control', { action: 'resume', text: null });
    // A failed resume surfaces its error and does not flip the believed state to paused.
    native.invoke.mockRejectedValueOnce('Microphone could not resume: session activation failed');
    await expect(io.setListening(true)).rejects.toThrow('session activation failed');
    native.invoke.mockClear();
    await io.setListening(true);
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'resume', text: null });
    await io.stop();
  });
  it('forwards each call_control action and its result, and the shell interruption events, to the Mac log', async () => {
    const log = vi.fn();
    const client = { log, voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() } as unknown as CompanionClient;
    const io = companionCallIo(client);
    const events: CallEvent[] = [];
    const off = await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'interruption', state: 'began', reason: 'reason=builtInMicMuted' });
    native.handler({ type: 'state', state: 'paused' });
    await io.setListening(true);
    const names = log.mock.calls.map(c => c[0]);
    expect(names).toContain('call.invoke');
    expect(names).toContain('call.invoke_ok');
    expect(log).toHaveBeenCalledWith('call.invoke_ok', { t: expect.any(Number), action: 'resume' });
    expect(log).toHaveBeenCalledWith('call.native_event', expect.objectContaining({ type: 'interruption', state: 'began' }));
    expect(events).toContainEqual({ type: 'interruption', state: 'began', reason: 'reason=builtInMicMuted' });
    await io.stop(); off();
    log.mockClear();
    const { logCall } = await import('./call-diagnostics');
    logCall('after_call');
    expect(log).not.toHaveBeenCalled();
  });
  it('logs a native diag event to the Mac log without forwarding it or changing call state', async () => {
    const log = vi.fn();
    const client = { log, voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() } as unknown as CompanionClient;
    const io = companionCallIo(client);
    const events: CallEvent[] = [];
    const off = await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'diag', reason: 'start failed stage=record prepare=false category=playAndRecord' });
    expect(log).toHaveBeenCalledWith('call.native_event', { t: expect.any(Number), type: 'diag', detail: 'start failed stage=record prepare=false category=playAndRecord' });
    expect(events).toEqual([]);
    await io.stop(); off();
  });
  it('reports the end of a native segment before transcription, once per recording', async () => {
    const { io } = setup(); const events: CallEvent[] = [];
    await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'recording', path: '/tmp/a.m4a' });
    expect(events.map(e => e.type)).toEqual(['segment-end']);
    await flush();
    expect(events.map(e => e.type)).toEqual(['segment-end', 'segment']);
    native.handler({ type: 'recording', path: '/tmp/b.m4a' }); await flush();
    expect(events.filter(e => e.type === 'segment-end')).toHaveLength(2);
  });
  it('accepts more native recordings while local transcription is busy and preserves order', async () => {
    const { io, client } = setup(); const events: CallEvent[] = [];
    let finish!: (value: { text: string; durationMs: number; model: string }) => void;
    vi.mocked(client.transcribe!).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await io.listen(event => events.push(event)); await io.start();
    native.handler({ type: 'recording', path: '/tmp/first.m4a' }); await flush();
    native.handler({ type: 'recording', path: '/tmp/second.m4a' }); await flush();
    expect(client.transcribe).toHaveBeenCalledTimes(1);
    expect(native.invoke).not.toHaveBeenCalledWith('plugin:native-shell|call_control', expect.objectContaining({ action: 'pause' }));
    finish({ text: 'First utterance', durationMs: 1000, model: 'local' }); await flush();
    expect(client.transcribe).toHaveBeenNthCalledWith(2, { path: '/tmp/second.m4a' }, undefined, { gate: true });
    expect(events.filter(event => event.type === 'segment')).toEqual([{ type: 'segment', text: 'First utterance' }, { type: 'segment', text: 'Hello from the phone' }]);
    await io.stop();
  });
  it('does not deliver a transcription after hangup', async () => {
    const { io, client } = setup(); const events: CallEvent[] = [];
    let resolve!: (result: { text: string }) => void;
    vi.mocked(client.transcribe!).mockImplementation(() => new Promise(done => { resolve = done as typeof resolve; }));
    await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'recording', path: '/tmp/a.m4a' }); await flush();
    await io.stop(); resolve({ text: 'late words' }); await flush();
    expect(events.filter(e => e.type === 'segment')).toEqual([]);
  });
  it('checks Mac readiness before opening the microphone', async () => {
    const { io, client } = setup();
    vi.mocked(client.voice!).mockResolvedValue({ enabled: false, ready: false });
    await expect(io.start()).rejects.toThrow('voice is turned off on your Mac');
    expect(native.invoke).not.toHaveBeenCalled();
    vi.mocked(client.voice!).mockResolvedValue({ enabled: true, ready: false });
    await expect(io.start()).rejects.toThrow('voice model is not ready');
  });
  it('rethrows native call_control rejections (e.g. microphone denied) instead of swallowing them', async () => {
    const { io } = setup();
    native.invoke.mockRejectedValueOnce('Microphone access is off');
    await io.listen(() => {});
    await expect(io.start()).rejects.toThrow('Microphone access is off');
  });
  it('hangup while registering listeners prevents a delayed microphone start', async () => {
    const start = vi.fn(async () => {}), off = vi.fn();
    let register!: (off: () => void) => void;
    const controller = new VoiceCallController({ start, stop: async () => {}, setListening: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, listen: () => new Promise(done => { register = done; }) }, () => ({ isBusy: () => false, stopTurn: async () => {}, sendText: async () => {} }), { speak: false, mode: 'queue' });
    const pending = controller.begin(); await controller.end(); register(off); await pending;
    expect(start).not.toHaveBeenCalled(); expect(off).toHaveBeenCalled();
  });
});


afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
it('releases browser microphone access that arrives after hangup', async () => {
  native.supported = false;
  let grant!: (stream: MediaStream) => void;
  const track = { stop: vi.fn() };
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise<MediaStream>(done => { grant = done; }) } });
  const { io } = setup();
  await io.listen(() => {});
  const starting = io.start(); await flush();
  await io.stop();
  grant({ getTracks: () => [track] } as unknown as MediaStream);
  await starting;
  expect(track.stop).toHaveBeenCalledTimes(1);
});

it('endpoints browser speech and releases capture across a manual pause', async () => {
  vi.useFakeTimers(); native.supported = false;
  const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
  const getUserMedia = vi.fn(async () => {
    const track = tracks[getUserMedia.mock.calls.length - 1];
    return { getTracks: () => [track] };
  });
  let amplitude = 0, speechAmplitude = 0;
  const close = vi.fn(async () => {});
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('AudioContext', class {
    resume = async () => {}; close = close;
    meterCount = 0;
    createAnalyser() {
      const filtered = this.meterCount++ > 0;
      return { fftSize: 1024, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(filtered ? speechAmplitude : amplitude) };
    }
    createBiquadFilter() { return { frequency: { value: 0 }, connect() {} }; }
    createMediaStreamSource() { return { connect<T>(node: T) { return node; } }; }
  });
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported() { return true; }
    state = 'inactive'; mimeType = 'audio/mp4';
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['audio']) }); this.onstop?.(); }
  });
  const { client } = setup(); client.transcribeAudio = vi.fn(async () => ({ text: 'Browser utterance' }));
  const io = companionCallIo(client), events: CallEvent[] = [];
  const off = await io.listen(e => events.push(e)); await io.start();
  await vi.advanceTimersByTimeAsync(600); // quiet: lets the noise floor settle
  amplitude = speechAmplitude = 0.07;
  await vi.advanceTimersByTimeAsync(240);
  amplitude = speechAmplitude = 0;
  await vi.advanceTimersByTimeAsync(440);
  expect(client.transcribeAudio).not.toHaveBeenCalled();
  amplitude = speechAmplitude = 0.07;
  await vi.advanceTimersByTimeAsync(240);
  amplitude = speechAmplitude = 0;
  await vi.advanceTimersByTimeAsync(320);
  amplitude = 0.06; speechAmplitude = 0.01; // low-frequency chair movement
  await vi.advanceTimersByTimeAsync(160);
  amplitude = speechAmplitude = 0;
  await vi.advanceTimersByTimeAsync(240);
  amplitude = speechAmplitude = 0.08; // one metering window from a tap
  await vi.advanceTimersByTimeAsync(40);
  amplitude = speechAmplitude = 0;
  await vi.advanceTimersByTimeAsync(400);
  expect(client.transcribeAudio).toHaveBeenCalledTimes(1);
  expect(events).toContainEqual({ type: 'level', level: expect.closeTo(0.07, 5) });
  expect(events).toContainEqual({ type: 'segment', text: 'Browser utterance' });
  amplitude = speechAmplitude = 0.07;
  await vi.advanceTimersByTimeAsync(240);
  await io.setListening(false); // Drop even an utterance already in progress.
  expect(tracks[0].stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  const pausedEvents = events.length;
  await vi.advanceTimersByTimeAsync(22_000); // Loud input would force an endpoint if still captured.
  expect(events).toHaveLength(pausedEvents);
  expect(client.transcribeAudio).toHaveBeenCalledTimes(1);

  amplitude = speechAmplitude = 0;
  await io.setListening(true);
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(600);
  amplitude = speechAmplitude = 0.07;
  await vi.advanceTimersByTimeAsync(320);
  amplitude = speechAmplitude = 0;
  await vi.advanceTimersByTimeAsync(1400);
  expect(client.transcribeAudio).toHaveBeenCalledTimes(2);
  await io.stop(); off();
  expect(tracks[1].stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(2);
});

// --- end-of-turn detection (shared algorithm with CallEndpointer.swift) -------------------------
import { CallEndpointer, type EndpointDecision } from './call-endpointer';

const TICK = 0.04;
function rng(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; }
function builder(seed = 42) {
  const r = rng(seed), out: number[] = [];
  const between = (lo: number, hi: number) => lo + (hi - lo) * r();
  const ticks = (seconds: number) => Math.round(seconds / TICK);
  const api = {
    out,
    get seconds() { return out.length * TICK; },
    noise(level: number, seconds: number) { for (let i = 0; i < ticks(seconds); i++) out.push(level * between(0.7, 1.3)); return api; },
    speech(peak: number, level: number, seconds: number) {
      let left = ticks(seconds);
      while (left > 0) {
        const on = Math.min(left, ticks(between(0.15, 0.3)));
        for (let i = 0; i < on; i++) out.push(Math.max(peak * between(0.7, 1), level * between(0.7, 1.3)));
        left -= on;
        const off = Math.min(left, ticks(between(0.04, 0.12)));
        for (let i = 0; i < off; i++) out.push(level * between(0.7, 1.3));
        left -= off;
      }
      return api;
    },
    steady(level: number, seconds: number) { for (let i = 0; i < ticks(seconds); i++) out.push(level * between(0.9, 1.1)); return api; },
    click(level: number, seconds: number) { for (let i = 0; i < ticks(seconds); i++) out.push(level); return api; },
  };
  return api;
}
type Run = { starts: number[]; ends: { time: number; reason: string }[] };
function runNew(samples: number[]): Run {
  const e = new CallEndpointer(), run: Run = { starts: [], ends: [] };
  let t0 = 0;
  samples.forEach((a, i) => {
    const t = (i + 1) * TICK, d: EndpointDecision = e.tick(a, t - t0);
    if (d === 'speech-start') run.starts.push(t);
    else if (typeof d === 'object') { run.ends.push({ time: t, reason: d.endOfTurn }); e.reset(); t0 = t; }
  });
  return run;
}
/** The previous rule: fixed 0.003, 3 readings, 1.0 s of quiet, 20 s cut. */
function runOriginal(samples: number[]): Run {
  const run: Run = { starts: [], ends: [] };
  let readings = 0, heardAt: number | null = null, t0 = 0;
  samples.forEach((a, i) => {
    const abs = (i + 1) * TICK, t = abs - t0;
    readings = a > 0.003 ? Math.min(readings + 1, 3) : 0;
    if (readings === 3) { if (heardAt === null) run.starts.push(abs); heardAt = t; }
    if (heardAt !== null && readings === 0 && t - heardAt >= 1) { run.ends.push({ time: abs, reason: 'silence' }); heardAt = null; t0 = abs; }
    else if (t >= 20) { run.ends.push({ time: abs, reason: 'limit' }); heardAt = null; readings = 0; t0 = abs; }
  });
  return run;
}
const endsBySilence = (run: Run, speechEnd: number, within = 1.5) => {
  expect(run.starts).toHaveLength(1);
  expect(run.ends).toHaveLength(1);
  expect(run.ends[0].reason).toBe('silence');
  expect(run.ends[0].time).toBeGreaterThanOrEqual(speechEnd);
  expect(run.ends[0].time - speechEnd).toBeLessThanOrEqual(within);
};
const scenarios: Record<string, (seed?: number) => { samples: number[]; end: number; within?: number }> = {
  'quiet room, speech, then 0.006 room noise': (seed = 42) => { const b = builder(seed).noise(0.0008, 1).speech(0.08, 0.0008, 2); const end = b.seconds; b.noise(0.006, 4); return { samples: b.out, end, within: 3.5 }; },
  'noise 0.005 throughout': (seed = 42) => { const b = builder(seed).noise(0.005, 1).speech(0.08, 0.005, 2); const end = b.seconds; b.noise(0.005, 4); return { samples: b.out, end }; },
  'loud cafe 0.012': (seed = 42) => { const b = builder(seed).noise(0.012, 1).speech(0.1, 0.012, 2); const end = b.seconds; b.noise(0.012, 4); return { samples: b.out, end }; },
  'a 400 ms pause mid-sentence stays one utterance': (seed = 42) => { const b = builder(seed).noise(0.0008, 1).speech(0.08, 0.0008, 1).noise(0.0008, 0.4).speech(0.08, 0.0008, 1); const end = b.seconds; b.noise(0.0008, 3); return { samples: b.out, end }; },
  'an 80 ms click 500 ms into the silence delays the endpoint by at most 150 ms': (seed = 42) => { const b = builder(seed).noise(0.0008, 1).speech(0.08, 0.0008, 2); const end = b.seconds; b.noise(0.0008, 0.5).click(0.05, 0.08).noise(0.0008, 3); return { samples: b.out, end, within: 1.19 }; },
  'a steady 0.06 level held 3 s is not cut early': (seed = 42) => { const b = builder(seed).noise(0.0008, 1).steady(0.06, 3); const end = b.seconds; b.noise(0.0008, 3); return { samples: b.out, end }; },
  'a quiet speaker 0.01 in a quiet room starts and ends': (seed = 42) => { const b = builder(seed).noise(0.0006, 1).speech(0.01, 0.0006, 2); const end = b.seconds; b.noise(0.0006, 3); return { samples: b.out, end }; },
  // A plane / wind arrives mid-utterance and never goes away: the in-utterance floor must absorb it.
  'steady noise 2x the room floor starting mid-utterance (0.0016)': (seed = 42) => { const b = builder(seed).noise(0.0008, 1).speech(0.05, 0.0008, 2).speech(0.05, 0.0016, 4); const end = b.seconds; b.noise(0.0016, 6); return { samples: b.out, end, within: 3 }; },
  'steady noise 4x the room floor starting mid-utterance (0.0032)': (seed = 42) => { const b = builder(seed).noise(0.0008, 1).speech(0.05, 0.0008, 2).speech(0.05, 0.0032, 4); const end = b.seconds; b.noise(0.0032, 6); return { samples: b.out, end, within: 3 }; },
  'steady noise 8x the room floor starting mid-utterance (0.0064)': (seed = 42) => { const b = builder(seed).noise(0.0008, 1).speech(0.05, 0.0008, 2).speech(0.05, 0.0064, 4); const end = b.seconds; b.noise(0.0064, 6); return { samples: b.out, end, within: 3.5 }; },
  'loud plane 0.012 over quieter speech 0.03 starting mid-utterance': (seed = 42) => { const b = builder(seed).noise(0.0008, 1).speech(0.03, 0.0008, 2).speech(0.03, 0.012, 6); const end = b.seconds; b.noise(0.012, 8); return { samples: b.out, end, within: 4.5 }; },
  'continuous speech with short pauses for 12 s is not cut early': (seed = 42) => { const b = builder(seed).noise(0.0008, 1); for (let i = 0; i < 6; i++) b.speech(0.05, 0.0008, 1.8).noise(0.0008, 0.25); const end = b.seconds; b.noise(0.0008, 3); return { samples: b.out, end }; },
};
describe('end-of-turn detection', () => {
  for (const [name, build] of Object.entries(scenarios)) it(name, () => { const s = build(); endsBySilence(runNew(s.samples), s.end, s.within); });
  it('reference: the old fixed 0.003 rule never ends a turn in room noise', () => {
    for (const name of ['quiet room, speech, then 0.006 room noise', 'noise 0.005 throughout', 'loud cafe 0.012']) {
      expect(runOriginal(scenarios[name]().samples).ends, name).toEqual([]);
    }
  });
  it('noise only at 0.006 for 10 s never starts speech once the floor has settled', () => {
    expect(runNew(builder().noise(0.006, 10).out).starts).toEqual([]);
  });
  it('continuous speech is cut 120 s after speech start with reason limit (not 20 s into the recording)', () => {
    const run = runNew(builder().noise(0.0008, 1).steady(0.06, 125).out);
    expect(run.ends[0].reason).toBe('limit'); expect(run.ends[0].time - run.starts[0]).toBeCloseTo(120, 0);
  });
  it('ignores speech-like readings during the settle window but keeps the learned floor', () => {
    const e = new CallEndpointer(); let t = 0;
    for (let i = 0; i < 50; i++) e.tick(0.004, t += TICK);
    const learned = e.floor; e.reset(0.3); t = 0;
    const early = Array.from({ length: 7 }, () => e.tick(0.2, t += TICK));
    expect(early).not.toContain('speech-start'); expect(e.floor).toBeGreaterThan(0.003);
    expect(learned).toBeGreaterThan(0.003);
    expect(Array.from({ length: 5 }, () => e.tick(0.2, t += TICK))).toContain('speech-start');
  });
  it('requires the high-pass speech check to start (chair movement does not start a turn)', () => {
    const e = new CallEndpointer(); let t = 0;
    for (let i = 0; i < 40; i++) e.tick(0.0008, t += TICK);
    expect(Array.from({ length: 10 }, () => e.tick(0.06, t += TICK, false))).not.toContain('speech-start');
  });
  it('holds for every scenario across 100 seeds', () => {
    for (let seed = 1; seed <= 100; seed++) for (const [name, build] of Object.entries(scenarios)) {
      const sc = build(seed);
      try { endsBySilence(runNew(sc.samples), sc.end, sc.within); } catch (e) { throw new Error(`${name} failed on seed ${seed}: ${e instanceof Error ? e.message : e}`); }
    }
  });
});

/** Native iPhone call -> real controller: the Mac only scores Smart Turn when the upload asks for it (`gate`), like the web path. */
describe('native call asks the Mac for Smart Turn and feeds the controller timer', () => {
  beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); native.supported = true; });
  afterEach(() => { vi.useRealTimers(); });
  const run = async (text: string, score: number | null, macScores = true) => {
    const log = vi.fn();
    const client = {
      log, voice: vi.fn(async () => ({ enabled: true, ready: true })),
      // Fake Mac: only scores (and only answers `turnComplete`) when the request carries gate:true.
      transcribe: vi.fn(async (_f: unknown, _p: unknown, options?: { gate?: boolean }) => (options?.gate && macScores ? { text, turnComplete: score } : { text })),
    } as unknown as CompanionClient;
    const sent: { text: string; atMs: number }[] = [];
    const t0 = Date.now();
    const controller = new VoiceCallController(companionCallIo(client), () => ({ isBusy: () => false, stopTurn: async () => {}, sendText: async (value: string) => { sent.push({ text: value, atMs: Date.now() - t0 }); } }), { speak: false, mode: 'queue' });
    await controller.begin();
    native.handler({ type: 'state', state: 'listening' });
    native.handler({ type: 'speech-start' });
    await vi.advanceTimersByTimeAsync(2000);
    native.handler({ type: 'recording', path: '/tmp/turn.m4a', msSinceVoiced: 300 });
    await vi.advanceTimersByTimeAsync(6000);
    return { sent, log, client };
  };
  it('complete turn (score 0.9) dispatches at the short target, not the 3 s legacy timer', async () => {
    const { sent, client, log } = await run('What is the weather in Paris?', 0.9);
    expect(client.transcribe).toHaveBeenCalledWith({ path: '/tmp/turn.m4a' }, undefined, { gate: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].atMs).toBeLessThan(2000 + 1500); // voiced audio ended ~1.7 s in; 800 ms target, never 3 s after it
    expect(log).toHaveBeenCalledWith('call.turn_timing', expect.objectContaining({ stage: 'transcript_ready', turnComplete: 0.9 }));
    expect(log).not.toHaveBeenCalledWith('call.turn_score_missing', expect.anything());
  });
  it('incomplete turn (score 0.2) keeps the long wait', async () => {
    const { sent } = await run('I want to check the weather in', 0.2);
    expect(sent).toHaveLength(1);
    expect(sent[0].atMs).toBeGreaterThanOrEqual(2000 - 300 + 3000);
  });
  it('scoring failure (null) falls back to the legacy timer LOUDLY', async () => {
    const { sent, log } = await run('What is the weather in Paris?', null);
    expect(sent).toHaveLength(1);
    expect(sent[0].atMs).toBeGreaterThanOrEqual(2000 - 300 + 3000);
    expect(log).toHaveBeenCalledWith('call.turn_score_missing', expect.objectContaining({ reason: 'model_error' }));
    expect(log).toHaveBeenCalledWith('call.voice_turn_model_missing', expect.objectContaining({ reason: 'error' }));
  });
  it('host without scoring (field absent) also logs the fallback by name', async () => {
    const { log } = await run('What is the weather in Paris?', 0.9, false);
    expect(log).toHaveBeenCalledWith('call.turn_score_missing', expect.objectContaining({ reason: 'host_did_not_score' }));
  });
});

describe('companion call sent chime', () => {
  it('offers playSentChime only with the native call, and requests the playChime action with the turn id as text', async () => {
    native.supported = false;
    expect(setup().io.playSentChime).toBeUndefined();
    native.supported = true;
    const { io } = setup();
    expect(typeof io.playSentChime).toBe('function');
    await io.playSentChime!('turn-42');
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'playChime', text: 'turn-42' });
  });
  it('a failing native playChime rejects (so the controller logs play_failed) instead of resolving silently', async () => {
    const { io } = setup();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    native.invoke.mockRejectedValueOnce(new Error('no audio session'));
    await expect(io.playSentChime!('turn-1')).rejects.toThrow('no audio session');
  });
  it('forwards the native chime event to the controller', async () => {
    const { io } = setup(); const events: CallEvent[] = [];
    const off = await io.listen(e => events.push(e)); await io.start();
    native.handler({ type: 'chime', state: 'played', turn: 'turn-1', route: 'speaker', mode: 'voice_processing', chimeMs: 120 });
    expect(events).toContainEqual({ type: 'chime', state: 'played', turn: 'turn-1', route: 'speaker', mode: 'voice_processing', chimeMs: 120 });
    await io.stop(); off();
  });
  it('forwards voice_sent_chime to the Mac log as call.voice_sent_chime and appends it to the phone diagnostics file', async () => {
    const log = vi.fn();
    const client = { log, voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn() } as unknown as CompanionClient;
    const io = companionCallIo(client);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const off = await io.listen(() => {}); await io.start();
    const { voiceLog } = await import('../conversation/voiceLog');
    voiceLog('voice_sent_chime', { turn: 'turn-1', played: true, route: 'speaker' });
    expect(log).toHaveBeenCalledWith('call.voice_sent_chime', { t: expect.any(Number), turn: 'turn-1', played: true, route: 'speaker' });
    expect(native.invoke).toHaveBeenCalledWith('plugin:native-shell|call_control', { action: 'diag', text: expect.stringMatching(/^voice_sent_chime \{.*"turn":"turn-1".*"played":true.*"route":"speaker"/) });
    info.mockRestore();
    await io.stop(); off();
  });
});
