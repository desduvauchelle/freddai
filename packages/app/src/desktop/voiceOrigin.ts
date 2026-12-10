/** Tracks whether a draft was filled by dictation, so a voice-originated send can pop confetti. Keyed by thread id (or "new"). */
const voiceDrafts = new Set<string>();
export const markVoice = (key: string): void => { voiceDrafts.add(key); };
export const clearVoice = (key: string): void => { voiceDrafts.delete(key); };
/** Returns whether the draft was voice-originated and clears the flag (one-shot, call at send time). */
export function consumeVoice(key: string): boolean { return voiceDrafts.delete(key); }
