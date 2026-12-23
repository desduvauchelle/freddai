import { useSyncExternalStore } from 'react';
import { addVoiceLogTap } from './voiceLog';
import { addCallLogTap } from '../mobile/call-diagnostics';

/** One recorded event as sent to the Mac: `{t_ms, seq, event, ...payload}` (the Mac adds `src` and `mac_rx_ms`). */
export type DebugEvent = { t_ms: number; seq: number; event: string; [key: string]: unknown };

type Timer = ReturnType<typeof setTimeout>;
export type CallDebugBufferOptions = {
  send: (events: DebugEvent[], final: boolean) => Promise<unknown>;
  flushMs?: number; maxBatch?: number; maxBuffer?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};
export type CallDebugBuffer = {
  push(event: string, fields?: Record<string, unknown>): void;
  flush(final?: boolean): Promise<void>;
  stop(): Promise<void>;
  dropped(): number;
};

/** Payload fields that would overwrite the envelope are renamed so the analyzer can always trust `seq`, `t_ms`, `event`. */
const RENAMED: Record<string, string> = { seq: 'chunk_seq', src: 'payload_src', t_ms: 'payload_t_ms', event: 'payload_event' };

const describeError = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Batches call-debug events for the Mac: flushes every `flushMs` or as soon as `maxBatch` are queued, never has more than one send in flight,
 * keeps a failed batch at the front of the queue (order is never changed), and drops the OLDEST events (loudly) beyond `maxBuffer`. Never throws into the call.
 */
export function createCallDebugBuffer(options: CallDebugBufferOptions): CallDebugBuffer {
  const { send, flushMs = 500, maxBatch = 50, maxBuffer = 5000, now = Date.now } = options;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? (timer => clearTimeout(timer));
  let queue: DebugEvent[] = [];
  let seq = 0, droppedTotal = 0, stopped = false, finalSent = false, failing = false;
  let timer: Timer | null = null;
  let dropEvent: DebugEvent | null = null;
  let running: Promise<void> = Promise.resolve();

  const arm = () => {
    if (timer !== null || stopped || !queue.length) return;
    timer = setTimer(() => { timer = null; void flush(); }, flushMs);
  };
  const disarm = () => { if (timer !== null) { clearTimer(timer); timer = null; } };

  const enqueue = (event: DebugEvent) => {
    queue.push(event);
    if (queue.length <= maxBuffer) return;
    const over = queue.length - maxBuffer;
    queue = queue.slice(over);
    droppedTotal += over;
    console.warn(`[call-debug] buffer full (${maxBuffer}): dropped ${droppedTotal} oldest events so far`);
    if (dropEvent && queue.includes(dropEvent)) { dropEvent.count = droppedTotal; return; }
    // One marker per drop episode (an episode ends when a send succeeds), carrying the running total.
    const marker: DebugEvent = { t_ms: now(), seq: ++seq, event: 'call_debug_dropped', count: droppedTotal };
    dropEvent = marker;
    queue.push(marker);
    if (queue.length > maxBuffer) { queue.shift(); droppedTotal += 1; marker.count = droppedTotal; }
  };

  const drain = async (final: boolean) => {
    try {
      while (queue.length || (final && !finalSent)) {
        const batch = queue.slice(0, maxBatch);
        const last = final && queue.length <= maxBatch;
        try { await send(batch, last); } catch (e) {
          if (!failing) console.warn('[call-debug] send failed; will retry with the next flush', describeError(e));
          failing = true;
          return;
        }
        failing = false;
        const sent = new Set(batch);
        while (queue.length && sent.has(queue[0])) queue.shift();
        if (dropEvent && sent.has(dropEvent)) dropEvent = null;
        if (last) { finalSent = true; return; }
      }
    } catch (e) { console.warn('[call-debug] flush failed', describeError(e)); }
  };

  function flush(final = false): Promise<void> {
    disarm();
    running = running.then(async () => { await drain(final); arm(); }, () => undefined);
    return running;
  }

  return {
    push(event, fields = {}) {
      if (stopped) return;
      try {
        const payload: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(fields)) payload[RENAMED[key] ?? key] = value;
        enqueue({ t_ms: now(), seq: ++seq, event, ...payload });
        if (queue.length >= maxBatch) void flush(); else arm();
      } catch (e) { console.warn('[call-debug] push failed', describeError(e)); }
    },
    flush,
    async stop() {
      if (stopped) return running;
      stopped = true;
      disarm();
      // The final send gets a few immediate attempts; stopping must never hang or throw.
      for (let attempt = 0; attempt < 3 && !finalSent; attempt++) await flush(true);
      if (!finalSent) console.warn(`[call-debug] final flush failed; ${queue.length} events were not delivered`);
    },
    dropped: () => droppedTotal,
  };
}

type Recorder = { session: string; src: string; buffer: CallDebugBuffer; offs: Array<() => void> };
let recorder: Recorder | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());

/** Starts recording this call: voice-log and call-log lines are tapped into a buffer that is sent to the Mac. Call only when the Mac says debug is on. */
export function startCallDebug({ session, send, src }: { session: string; send: (events: DebugEvent[], final: boolean) => Promise<unknown>; src: string }): void {
  void stopCallDebug();
  const buffer = createCallDebugBuffer({ send });
  const push = (event: string, fields: Record<string, unknown>) => buffer.push(event, fields);
  recorder = { session, src, buffer, offs: [addVoiceLogTap(push), addCallLogTap(push)] };
  notify();
}

/** Final flush and teardown of the active recorder. Never throws. */
export async function stopCallDebug(): Promise<void> {
  const current = recorder;
  if (!current) return;
  recorder = null;
  current.offs.forEach(off => off());
  notify();
  try { await current.buffer.stop(); } catch (e) { console.warn('[call-debug] stop failed', describeError(e)); }
}

/** Sends what is buffered now (best effort, never throws): used just before the Mac is told to stop recording. */
export async function flushCallDebug(): Promise<void> {
  try { await recorder?.buffer.flush(); } catch (e) { console.warn('[call-debug] flush failed', describeError(e)); }
}

/** One boolean check when Debug is off. */
export function callDebugEvent(event: string, fields: Record<string, unknown> = {}): void {
  if (recorder) recorder.buffer.push(event, fields);
}

export const callDebugSession = (): string | null => recorder?.session ?? null;

/** True between `startCallDebug` and `stopCallDebug`: drives the visible "Debug recording" indicator. */
export function useCallDebugActive(): boolean {
  return useSyncExternalStore(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => recorder !== null, () => false);
}
