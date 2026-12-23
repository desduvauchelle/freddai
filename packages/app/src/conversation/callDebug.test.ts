import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callDebugEvent, callDebugSession, createCallDebugBuffer, startCallDebug, stopCallDebug, type DebugEvent } from './callDebug';
import { voiceLog } from './voiceLog';
import { logCall } from '../mobile/call-diagnostics';

type Sent = { events: DebugEvent[]; final: boolean };
function harness(options: Partial<Parameters<typeof createCallDebugBuffer>[0]> = {}) {
  const sent: Sent[] = [];
  let fail = 0;
  const send = vi.fn(async (events: DebugEvent[], final: boolean) => {
    if (fail > 0) { fail--; throw new Error('relay down'); }
    sent.push({ events: [...events], final });
  });
  let clock = 1000;
  const buffer = createCallDebugBuffer({ send, now: () => ++clock, ...options });
  return { buffer, send, sent, failNext: (n: number) => { fail = n; }, seqs: () => sent.flatMap(s => s.events.map(e => e.seq)) };
}

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(async () => { await stopCallDebug(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('createCallDebugBuffer', () => {
  it('flushes by time', async () => {
    const h = harness();
    h.buffer.push('a', { x: 1 });
    h.buffer.push('b');
    expect(h.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].events.map(e => [e.seq, e.event])).toEqual([[1, 'a'], [2, 'b']]);
    expect(h.sent[0].events[0]).toMatchObject({ x: 1 });
    expect(h.sent[0].final).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.send).toHaveBeenCalledTimes(1); // nothing pending: no timer, no empty sends
  });

  it('flushes as soon as maxBatch events are queued', async () => {
    const h = harness({ maxBatch: 3 });
    for (let i = 0; i < 3; i++) h.buffer.push('e');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sent.map(s => s.events.length)).toEqual([3]);
  });

  it('never has two sends in flight', async () => {
    let inFlight = 0, peak = 0;
    const send = vi.fn(async (_events: DebugEvent[], _final: boolean) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setTimeout(r, 100)); inFlight--; });
    const buffer = createCallDebugBuffer({ send, maxBatch: 2 });
    for (let i = 0; i < 8; i++) buffer.push('e');
    await vi.advanceTimersByTimeAsync(2000);
    expect(peak).toBe(1);
    expect(send.mock.calls.flatMap(c => (c[0]).map(e => e.seq))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('retries a failed batch with the next flush, in order and without loss', async () => {
    const h = harness();
    h.failNext(2);
    h.buffer.push('a'); h.buffer.push('b');
    await vi.advanceTimersByTimeAsync(500); // fails
    h.buffer.push('c');
    await vi.advanceTimersByTimeAsync(500); // fails again
    expect(h.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(500); // succeeds with everything, in order
    expect(h.seqs()).toEqual([1, 2, 3]);
    expect(console.warn).toHaveBeenCalledTimes(1); // once per failure streak
  });

  it('bounds the queue, drops the oldest and records one call_debug_dropped marker', async () => {
    const h = harness({ maxBuffer: 5, maxBatch: 1000, flushMs: 100 });
    h.failNext(1);
    for (let i = 0; i < 9; i++) h.buffer.push('e', { i });
    expect(h.buffer.dropped()).toBeGreaterThan(0);
    expect(console.warn).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100); // fails
    await vi.advanceTimersByTimeAsync(100); // delivered
    const all = h.sent.flatMap(s => s.events);
    const markers = all.filter(e => e.event === 'call_debug_dropped');
    expect(markers).toHaveLength(1);
    expect(markers[0].count).toBe(h.buffer.dropped());
    expect(all.length).toBeLessThanOrEqual(5);
    const seqs = all.map(e => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(all.find(e => e.event === 'e' && e.i === 0)).toBeUndefined(); // the oldest are gone
  });

  it('sends a final batch on stop, even with nothing pending, and stops accepting events', async () => {
    const h = harness();
    await h.buffer.stop();
    expect(h.sent).toEqual([{ events: [], final: true }]);
    h.buffer.push('late');
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('marks only the last batch final and delivers everything on stop', async () => {
    const h = harness({ maxBatch: 2 });
    for (let i = 0; i < 5; i++) h.buffer.push('e');
    await h.buffer.stop();
    expect(h.seqs()).toEqual([1, 2, 3, 4, 5]);
    expect(h.sent.filter(s => s.final)).toHaveLength(1);
    expect(h.sent.at(-1)!.final).toBe(true);
  });

  it('never throws into the call when sends keep failing', async () => {
    const h = harness();
    h.failNext(99);
    h.buffer.push('a');
    await expect(h.buffer.stop()).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
  });

  it('renames payload fields that would collide with the envelope', async () => {
    const h = harness();
    h.buffer.push('chunk', { seq: 7, src: 'x', t_ms: 1, event: 'y', ok: true });
    await h.buffer.flush();
    expect(h.sent[0].events[0]).toMatchObject({ seq: 1, event: 'chunk', chunk_seq: 7, payload_src: 'x', payload_t_ms: 1, payload_event: 'y', ok: true });
    expect(h.sent[0].events[0].t_ms).toBeGreaterThan(1000);
    expect(h.sent[0].events[0]).not.toHaveProperty('src');
  });
});

describe('active recorder', () => {
  it('does nothing when no recorder is started: no sends, no timers, no taps', async () => {
    const before = vi.getTimerCount();
    callDebugEvent('nobody_listens', { a: 1 });
    voiceLog('voice_listening', {});
    logCall('anything', {});
    expect(vi.getTimerCount()).toBe(before);
    expect(callDebugSession()).toBeNull();
  });

  it('taps voice_* and call.* events and sends them with the session, final on stop', async () => {
    const send = vi.fn(async (_events: DebugEvent[], _final: boolean) => ({ accepted: 1 }));
    startCallDebug({ session: 's1', src: 'phone', send });
    expect(callDebugSession()).toBe('s1');
    voiceLog('voice_listening', { on: true });
    logCall('prewarm_sent', { n: 1 });
    callDebugEvent('phone_speech_start', {});
    await stopCallDebug();
    const events = send.mock.calls.flatMap(c => c[0]);
    expect(events.map(e => e.event)).toEqual(['voice_listening', 'call.prewarm_sent', 'phone_speech_start']);
    expect(send.mock.calls.at(-1)![1]).toBe(true);
    expect(callDebugSession()).toBeNull();
    // Taps are gone after stop.
    voiceLog('voice_listening', {});
    await vi.advanceTimersByTimeAsync(2000);
    expect(send.mock.calls.flatMap(c => c[0])).toHaveLength(3);
  });
});
