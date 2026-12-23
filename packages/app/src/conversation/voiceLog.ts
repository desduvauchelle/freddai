/** Structured timing lines for the speech path (`voice_chunk`, `voice_played`, `voice_satellite_*`, `voice_cue`, `voice_listening`): one JSON object per line behind a stable prefix, so a log can be grepped and diffed against the host's own trace. The app has no shared client logger; this is console.info like the call diagnostics.
 * The desktop app registers a sink (`setVoiceLogSink`) so the same lines also reach native.log; without one (mobile, tests) it is console only. */
type Sink = (line: string) => void;
let sink: Sink | null = null;
/** Desktop host only: forwards every voice line (prefixed with `ts=<epoch ms>`) to the native log. */
export function setVoiceLogSink(next: Sink | null): void { sink = next; }

type Mirror = (event: string, fields: Record<string, unknown>) => void;
let mirror: Mirror | null = null;
/** Phone only: receives (event, fields) of every voice line so the call's transitions can be forwarded to the Mac's native.log. */
export function setVoiceLogMirror(next: Mirror | null): void { mirror = next; }

type Tap = (event: string, fields: Record<string, unknown>) => void;
const taps = new Set<Tap>();
/** Call-debug recorder: receives (event, fields) of EVERY voice line (not just the forwarded subset), in addition to the sink and mirror. Returns the remover. */
export function addVoiceLogTap(fn: Tap): () => void { taps.add(fn); return () => { taps.delete(fn); }; }

export function voiceLog(event: string, fields: Record<string, unknown> = {}): void {
  let body: string;
  try { body = JSON.stringify(fields); } catch { body = String(fields); }
  const line = `${event} ${body}`;
  console.info(line);
  try { sink?.(`ts=${Date.now()} ${line}`); } catch { /* logging must never break a call */ }
  // `t` is the phone's own clock (the Mac's `ts=` on a forwarded line is its receive time).
  try { mirror?.(event, { t: Date.now(), ...fields }); } catch { /* logging must never break a call */ }
  if (taps.size) for (const tap of [...taps]) { try { tap(event, fields); } catch { /* a debug tap must never break a call */ } }
}
