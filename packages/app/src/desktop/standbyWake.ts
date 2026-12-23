import { WAKE } from "./voiceCommands";

const GREETING = ["hey", "hi", "hay", "okay", "ok"];
const SEP = "[\\s,.!?;:\\-–—\"“”'‘’]";
/** The wake phrase wherever it sits: greeting words (also run together, "heyfreddy"), then the name ("fred e" as two tokens too), then trailing punctuation. */
const WAKE_PHRASE = new RegExp(`(?<![\\p{L}\\p{N}])(?:(?:${GREETING.join("|")})(?:${SEP}+|(?=fred)))*(?:${WAKE.join("|")}|fred${SEP}+e)(?![\\p{L}\\p{N}])${SEP}*`, "iu");
/** The native pre-roll can carry up to ~1.5 s of audio from before the wake: that many words in front of the phrase are dropped with it. */
const MAX_WORDS_BEFORE = 8;

/**
 * Standby Mode: the transcript of a post-wake command contains the words that woke Freddy ("Hey Freddy, what's on my calendar").
 * Returns what the user asked after them, or "" when nothing but the wake phrase (and punctuation) was said.
 * When there is no wake phrase (native already verified the wake) the text is returned as it is.
 */
export function stripWakePhrase(text: string): string {
  const match = WAKE_PHRASE.exec(text);
  let rest = text.trim();
  if (match) {
    const before = text.slice(0, match.index).match(/[\p{L}\p{N}'’]+/gu)?.length ?? 0;
    if (before <= MAX_WORDS_BEFORE) rest = text.slice(match.index + match[0].length).trim();
  }
  return /[\p{L}\p{N}]/u.test(rest) ? rest : "";
}
