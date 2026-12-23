import { invoke as coreInvoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/**
 * JS-side trace that does NOT go through Tauri IPC (on iOS every invoke is a fetch to ipc://, which is what we are
 * diagnosing). Lines are posted to the native `freddaiDiag` message handler, which persists them. Native also pulls
 * `window.__freddaiDiag.summary()` every 2s.
 */
type Entry = { id: number; op: string; cmd: string; at: number; stuck: number };
type DiagWindow = Window & {
  webkit?: { messageHandlers?: { freddaiDiag?: { postMessage?: (line: string) => void } } };
  __freddaiDiag?: { summary: () => string };
  __TAURI_INTERNALS__?: { invoke?: (cmd: string, args?: unknown, options?: unknown) => Promise<unknown> };
};

const STUCK_AT = [5_000, 15_000, 60_000];
const pending = new Map<number, Entry>();
const polls = new Map<string, number>();
let seq = 0, started = 0, ended = 0, errors = 0, lastEndAt = 0;
let installed = false, wrapped = false;
let timer: ReturnType<typeof setInterval> | undefined;
let unlistenTransport: (() => void) | undefined;

const win = (): DiagWindow | null => (typeof window === 'undefined' ? null : (window as DiagWindow));
const clip = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').slice(0, max);

/** Formats a `companion-transport` event from the Rust client (mobile.rs `emit_transport`) as a trace line (without the timestamp). */
export function formatTransportEvent(payload: unknown): string {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const kind = clip(p.kind || 'unknown', 20);
  const keys = kind === 'changed' ? ['from', 'to', 'reason', 'op'] : kind === 'probe' ? ['result', 'elapsed_ms', 'op'] : Object.keys(p).filter(k => k !== 'kind');
  return `transport.${kind}${keys.map(k => ` ${clip(k, 20)}=${clip(p[k], 80)}`).join('')}`;
}

/** Forwards the Rust client's transport changes and LAN probes into the diag stream (so a fallback off the LAN shows in the Mac's native.log). */
function listenTransport(): void {
  stopListeningTransport();
  let stale = false;
  unlistenTransport = () => { stale = true; };
  listen('companion-transport', event => jsTrace(formatTransportEvent(event.payload)))
    .then(un => { if (stale) un(); else unlistenTransport = () => { stale = true; un(); }; })
    .catch(error => jsTrace(`transport.listen_failed err=${clip(error instanceof Error ? error.message : error, 120)}`));
}
function stopListeningTransport(): void { unlistenTransport?.(); unlistenTransport = undefined; }

/** Posts `<epoch ms> <line>` to the native diag log (iOS only) and the console. Never throws. */
export function jsTrace(line: string): void {
  try {
    const text = `${Date.now()} ${line}`;
    console.info('[jstrace]', text);
    win()?.webkit?.messageHandlers?.freddaiDiag?.postMessage?.(text);
  } catch { /* tracing must never break the app */ }
}

const opOf = (cmd: string, args: unknown): string => {
  if (cmd === 'companion_composer') {
    const operation = (args as { operation?: unknown } | undefined)?.operation;
    if (typeof operation === 'string' && operation) return operation;
  }
  return cmd;
};

function track<T>(cmd: string, args: unknown, run: () => Promise<T>): Promise<T> {
  const entry: Entry = { id: ++seq, op: opOf(cmd, args), cmd, at: Date.now(), stuck: 0 };
  const quiet = entry.op === 'client_log'; // forwarded diag lines travel through client_log; tracing it would feed back
  pending.set(entry.id, entry);
  started++;
  if (!quiet) jsTrace(`req.start id=${entry.id} op=${entry.op}`);
  const finish = (error?: unknown, failed = false) => {
    pending.delete(entry.id);
    ended++; lastEndAt = Date.now();
    const ms = Date.now() - entry.at;
    if (failed) { errors++; jsTrace(`req.error id=${entry.id} op=${entry.op} ms=${ms} err=${clip(error instanceof Error ? error.message : typeof error === 'string' ? error : safeJson(error), 120)}`); }
    else if (!quiet) jsTrace(`req.end id=${entry.id} op=${entry.op} ms=${ms}`);
  };
  let result: Promise<T>;
  try { result = run(); } catch (e) { finish(e, true); throw e; }
  return result.then(value => { finish(); return value; }, error => { finish(error, true); throw error; });
}

function safeJson(value: unknown): string { try { return JSON.stringify(value) ?? String(value); } catch { return String(value); } }

/** Drop-in for `invoke` from @tauri-apps/api/core. Traces only when `installJsTrace` could not wrap the internals (the production case). */
export function tracedInvoke<T>(cmd: string, ...rest: [args?: InvokeArgs, options?: InvokeOptions]): Promise<T> {
  // Spread `rest` so a pass-through call has exactly the caller's arguments.
  return installed && !wrapped ? track(cmd, rest[0], () => coreInvoke<T>(cmd, ...rest)) : coreInvoke<T>(cmd, ...rest);
}

function wrapInternals(): boolean {
  const internals = win()?.__TAURI_INTERNALS__;
  if (!internals) return false;
  const descriptor = Object.getOwnPropertyDescriptor(internals, 'invoke');
  if (!descriptor || typeof descriptor.value !== 'function' || !(descriptor.writable || descriptor.configurable)) return false;
  const original = descriptor.value as (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>;
  const wrapper = (cmd: string, args?: unknown, options?: unknown) => track(cmd, args, () => original.call(internals, cmd, args, options));
  try {
    if (descriptor.writable) internals.invoke = wrapper;
    else Object.defineProperty(internals, 'invoke', { ...descriptor, value: wrapper });
    return internals.invoke === wrapper;
  } catch { return false; }
}

function summary(): string {
  try {
    const now = Date.now();
    let oldest: Entry | undefined;
    for (const entry of pending.values()) if (!oldest || entry.at < oldest.at) oldest = entry;
    return `pending=${pending.size} oldest=${oldest ? `${oldest.op}#${oldest.id}:${now - oldest.at}ms` : 'none'} started=${started} ended=${ended} errors=${errors} lastEnd=${lastEndAt ? `${now - lastEndAt}ms` : 'never'} polls=${[...polls.keys()].join(',') || 'none'}`.slice(0, 300);
  } catch { return 'summary-error'; }
}

/** Idempotent. Call once at startup, before React renders. No-op outside Tauri. */
export function installJsTrace(): void {
  const w = win();
  if (installed || !w || !('__TAURI_INTERNALS__' in w)) return;
  installed = true;
  wrapped = wrapInternals();
  w.__freddaiDiag = { summary };
  timer = setInterval(() => {
    try {
      const now = Date.now();
      for (const entry of pending.values()) {
        const age = now - entry.at;
        if (entry.stuck < STUCK_AT.length && age >= STUCK_AT[entry.stuck]) {
          while (entry.stuck < STUCK_AT.length && age >= STUCK_AT[entry.stuck]) entry.stuck++;
          jsTrace(`req.stuck id=${entry.id} op=${entry.op} age=${age} pending=${pending.size}`);
        }
      }
    } catch { /* never throw from the watchdog */ }
  }, 1_000);
  w.addEventListener('error', (event: ErrorEvent) => jsTrace(`js.error msg=${clip(event.message, 200)} src=${clip(event.filename, 120)}:${event.lineno}:${event.colno}`));
  w.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    jsTrace(`js.unhandledrejection reason=${clip(reason instanceof Error ? `${reason.name}: ${reason.message}` : typeof reason === 'string' ? reason : safeJson(reason), 200)}`);
  });
  listenTransport();
  jsTrace(`jstrace.installed wrapped=${wrapped}`);
}

/** Records that a periodic loop started (`running`) or stopped. `reason` explains a stop. */
export function tracePoll(name: string, running: boolean, reason = 'cleanup'): void {
  if (running) { polls.set(name, (polls.get(name) ?? 0) + 1); jsTrace(`poll.start name=${name}`); }
  else { const left = (polls.get(name) ?? 1) - 1; if (left > 0) polls.set(name, left); else polls.delete(name); jsTrace(`poll.stop name=${name} reason=${clip(reason, 120)}`); }
}

/** Test hook. */
export function resetJsTraceForTests(): void {
  if (timer) clearInterval(timer);
  stopListeningTransport();
  timer = undefined; pending.clear(); polls.clear();
  seq = started = ended = errors = lastEndAt = 0; installed = wrapped = false;
}

/**
 * Rejects loudly when a Tauri IPC call has not settled after `ms`. On iOS every invoke is a fetch to ipc://localhost;
 * if that layer stops answering, callers that only reschedule after the promise settles would stall forever.
 * The underlying promise is left running; its late result is ignored.
 */
export function withIpcTimeout<T>(op: string, ms: number, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      jsTrace(`req.timeout op=${op} ms=${ms}`);
      console.error('[ipc] timeout', op, ms);
      reject(new Error(`The app's bridge to the native layer did not answer ${op} within ${ms / 1000}s`));
    }, ms);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

// Hot reload: drop the old listener so reloaded modules do not stack duplicates.
(import.meta as { hot?: { dispose(cb: () => void): void } }).hot?.dispose(stopListeningTransport);
