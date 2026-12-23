import { createContext, useContext } from "react";

/**
 * One place that turns sentences into audible speech, whatever the surface:
 * - host Mac: the local voice helper plays on the Mac's speakers;
 * - satellites (iPhone, iPad, Android, satellite Mac): the host Mac synthesises
 *   each sentence and the satellite plays the returned audio.
 *
 * An utterance is one spoken unit (one call reply, or one read-aloud message).
 * Sentences of an utterance share its id and are numbered seq 0, 1, 2…
 * Implementations never switch voice silently: any fallback or failure is
 * reported through a `notice` event that the UI must show.
 */
export type SpeechNoticeLevel = "error" | "warn" | "info";

export type SpeechEvent =
  /** The voice is being prepared (model loading, first audio being fetched). */
  | { type: "loading"; utterance: string }
  /** Optional progress of the utterance's synthesis: its first chunk was requested from the voice / its audio came back. Lets the caller bound a reply that never starts. */
  | { type: "progress"; utterance: string; stage: "requested" | "ready" | "drained"; seq: number }
  /** First audio of the utterance is audible. Exactly one per spoken utterance. */
  | { type: "start"; utterance: string }
  /** All audio of the utterance finished, or it was stopped. Exactly one per `start`,
   *  and also sent (without a `start`) when an utterance fails before any audio. */
  | { type: "end"; utterance: string; interrupted: boolean }
  /** Failure, degradation or fallback that the user must see.
   *  `device_voice` (info) means the device's system voice is being used instead. */
  | { type: "notice"; level: SpeechNoticeLevel; code: string; message: string };

/** Kind of boundary BEFORE a chunk; it sets the pause between the previous chunk and this one (clause 75 ms, sentence 300 ms, list item 450 ms, paragraph 500 ms). */
export type SpeechJoin = "clause" | "sentence" | "paragraph" | "item";
/** Optional extras for `speak`. Omitted (or ignored) for seq 0. */
export type SpeakOptions = {
  join?: SpeechJoin;
  /** Epoch ms when this chunk's text first became available in the UI (for end-to-end timing logs on the host). */
  textTs?: number;
};

export interface SpeechOutput {
  /** Which engine this output drives; "host" plays on the host Mac's speakers. */
  readonly kind: "host" | "satellite";
  /** Queue one chunk (a sentence, or the first clause of one). Resolves once queued; rejects if it cannot be spoken at all.
   *  `opts.join` is the boundary kind before this chunk (the output inserts the matching pause); `opts.textTs` feeds timing logs. */
  speak(utterance: string, seq: number, text: string, opts?: SpeakOptions): Promise<void>;
  /** Optional: synthesis may start now but nothing is played until `until` settles (true = go, false or rejection = drop the utterance).
   *  Used to overlap the first chunk's synthesis with closing the mic. Call before the utterance's first `speak`. */
  holdPlayback?(utterance: string, until: Promise<boolean>): void;
  /** Optional: a new call attached to this output. Utterance ids restart with every call, so ids remembered as stopped by an earlier call must be forgotten. */
  beginCall?(): void;
  /** No more sentences will come for this utterance. */
  finish(utterance: string): Promise<void>;
  /** Stop all speech now and drop everything queued. */
  stop(): Promise<void>;
  /** Prepare the voice ahead of time (optional warm-up; safe to call repeatedly). */
  warm(): Promise<void>;
  /** Free the voice's memory on the host when speech is no longer needed. */
  release(): Promise<void>;
  subscribe(listener: (event: SpeechEvent) => void): () => void;
}

const SpeechOutputContext = createContext<SpeechOutput | null>(null);

export const SpeechOutputProvider = SpeechOutputContext.Provider;

/** The surface's speech output, or null where speech is not available at all. */
export function useSpeechOutput(): SpeechOutput | null {
  return useContext(SpeechOutputContext);
}
