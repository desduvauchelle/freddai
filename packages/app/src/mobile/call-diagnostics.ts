/** Structured `companion.call.*` console events plus a loud, user-visible "can't start call" signal. */
export const CALL_PROBLEM_EVENT = 'freddai:call-problem';

const safe = (fields: Record<string, unknown>) => {
  try { return JSON.stringify(fields); } catch { return String(fields); }
};

type CallLogMirror = (name: string, fields: Record<string, unknown>) => void;
let mirror: CallLogMirror | null = null;
/** While a call is live, every `logCall` line is also forwarded (by the call transport) to the Mac's native.log. */
export function setCallLogMirror(next: CallLogMirror | null): void { mirror = next; }

type CallLogTap = (event: string, fields: Record<string, unknown>) => void;
const taps = new Set<CallLogTap>();
/** Call-debug recorder: receives every `logCall` line as `call.<name>`, in addition to the mirror. Returns the remover. */
export function addCallLogTap(fn: CallLogTap): () => void { taps.add(fn); return () => { taps.delete(fn); }; }

export function logCall(name: string, fields: Record<string, unknown> = {}): void {
  console.info(`companion.call.${name} ${safe(fields)}`);
  // `t` is the phone's own clock: the Mac's `ts=` on a forwarded line is its receive time, not when the event happened.
  try { mirror?.(name, { t: Date.now(), ...fields }); } catch { /* logging must never break a call */ }
  if (taps.size) for (const tap of [...taps]) { try { tap(`call.${name}`, fields); } catch { /* a debug tap must never break a call */ } }
}

/** Logs the reason and asks MobileApp to show it in its error surface. Never silent. */
export function reportCallProblem(reason: string, fields: Record<string, unknown> = {}): void {
  const message = /^(Can't start call|Could not|Call )/.test(reason) ? reason : `Can't start call: ${reason}`;
  console.error(`companion.call.blocked ${safe({ reason, ...fields })}`);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<string>(CALL_PROBLEM_EVENT, { detail: message }));
}

type BlockedSink = (event: string, fields: Record<string, unknown>) => void;
let blockedSink: BlockedSink | null = null;
/** Persistent channel for blocked call starts: the paired Mac's native.log (`companion.client event=call.blocked`), usable outside a call. */
export function setCallBlockedSink(next: BlockedSink | null): void { blockedSink = next; }

/** A call start was refused. Same loud user-visible error as `reportCallProblem`, plus one structured `call.blocked` line in the Mac's native.log. `source` names the code path. */
export function reportCallBlocked(reason: string, source: string, fields: Record<string, unknown> = {}): void {
  reportCallProblem(reason, { source, ...fields });
  try { blockedSink?.('call.blocked', { reason, source, ...fields }); } catch (e) { console.error('companion.call.blocked_log_failed', e); }
}
