/** Structured timing lines for the speech path (`voice_chunk`, `voice_played`, `voice_satellite_*`, `voice_cue`, `voice_listening`): one JSON object per line behind a stable prefix, so a log can be grepped and diffed against the host's own trace. The app has no shared client logger; this is console.info like the call diagnostics.
 * The desktop app registers a sink (`setVoiceLogSink`) so the same lines also reach native.log; without one (mobile, tests) it is console only. */
type Sink = (line: string) => void;
let sink: Sink | null = null;
/** Desktop host only: forwards every voice line (prefixed with `ts=<epoch ms>`) to the native log. */
export function setVoiceLogSink(next: Sink | null): void { sink = next; }

export function voiceLog(event: string, fields: Record<string, unknown> = {}): void {
  let body: string;
  try { body = JSON.stringify(fields); } catch { body = String(fields); }
  const line = `${event} ${body}`;
  console.info(line);
  try { sink?.(`ts=${Date.now()} ${line}`); } catch { /* logging must never break a call */ }
}
