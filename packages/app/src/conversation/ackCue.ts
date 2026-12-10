/** The "I heard you" cue: a soft two-note blip played the moment the user stops talking in a call, so the wait for the voice is not dead air.
 * Synthesised with WebAudio (no assets, like `officeShared/sound.ts`); one AudioContext is reused and resumed from the call-start gesture. */
import { voiceLog } from "./voiceLog";

export const ACK_CUE_KEY = "freddai.call.ackCue";
/** Length of the cue. Callers wait this long (plus a short tail) before opening the mic or starting speech. */
export const ACK_CUE_MS = 300;
const PEAK = 0.07;
const ATTACK_S = 0.035;
/** Two sine notes rising a major third, overlapping slightly; the filter takes the edge off. */
const NOTES = [{ f: 587.33, t: 0, d: 0.17 }, { f: 739.99, t: 0.12, d: 0.18 }] as const;
const LOWPASS_HZ = 1800;

/** On unless the user turned it off. */
export function loadAckCue(): boolean {
  try { return localStorage.getItem(ACK_CUE_KEY) !== "false"; } catch { return true; }
}
export function saveAckCue(on: boolean): void {
  try { localStorage.setItem(ACK_CUE_KEY, String(on)); } catch (error) { console.warn("voice_cue.pref_save_failed", error); }
}

let ctx: AudioContext | null = null;
function context(): AudioContext | null {
  if (ctx && ctx.state !== "closed") return ctx;
  const Ctor = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  try { ctx = new Ctor(); } catch (error) { console.warn("voice_cue.context_failed", error); ctx = null; }
  return ctx;
}

/** Call from the call-start user gesture so the cue can play later, when no gesture is in progress. */
export function primeAckCue(): void {
  const c = context();
  if (c?.state === "suspended") void c.resume().catch(error => console.warn("voice_cue.resume_failed", error));
}

/** Plays the cue now. Returns false (and says why in the log) when it could not be played. */
export function playAckCue(): boolean {
  const c = context();
  if (!c) { console.warn("voice_cue.unavailable"); return false; }
  try {
    if (c.state === "suspended") void c.resume().catch(error => console.warn("voice_cue.resume_failed", error));
    const filter = c.createBiquadFilter();
    filter.type = "lowpass"; filter.frequency.value = LOWPASS_HZ;
    filter.connect(c.destination);
    const base = c.currentTime;
    for (const note of NOTES) {
      const start = base + note.t, end = start + note.d;
      const osc = c.createOscillator(), gain = c.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(note.f, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(PEAK, start + ATTACK_S);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);
      osc.connect(gain); gain.connect(filter);
      osc.start(start); osc.stop(end + 0.02);
    }
    voiceLog("voice_cue", { state: c.state, ms: ACK_CUE_MS });
    return true;
  } catch (error) {
    console.warn("voice_cue.play_failed", error);
    return false;
  }
}
