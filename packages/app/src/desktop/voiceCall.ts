import { CallWindow, type WindowStatus } from "./callWindow";
import { remoteSpeech } from "../conversation/remoteSpeech";
import { useDesktopCallDebug } from "./callDebugDesktop";
import { desktopSpeechConnection } from "./commander/SpeechSettings";
/** Hands-free voice call: bundling / interrupt / speak state machine (framework-free, unit-testable) plus its Tauri binding and React hook. */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { VOICE_CALL_SUFFIX, createSpokenStream, extractSpoken, hasSpeech, hasSpokenBlock, untaggedSpeech, type SpokenChunk, type SpokenStream } from "../conversation/voiceCallMarkup";
import { ACK_CUE_MS, loadAckCue, playAckCue, primeAckCue, saveAckCue } from "../conversation/ackCue";
import { setVoiceLogSink, voiceLog } from "../conversation/voiceLog";
import { ListenVoiceGate, type VoiceRoute } from "./voiceCommands";
import { stripWakePhrase } from "./standbyWake";
import type { CallDelivery } from "./callDelivery";
import { snapshotForUtterance, type CallFocus, type CallFocusWire } from "../conversation/callFocus";
import type { Attachment } from "./types";
import { tauriLocalSpeech, useLocalVoice, localIoFromSpeech, logPlayed, type LocalPlayed, type LocalSpeechIo, type LocalVoiceStatus } from "./localVoice";
import { useSpeechOutput, type SpeechEvent, type SpeechOutput } from "../conversation/speechOutput";

export type CallMode = "interrupt" | "queue";
/** Mic problem kinds the Mac engine reports on a call error; absent for every other error. */
export type CallErrorKind = "mic_denied" | "mic_restricted" | "mic_silent";
/** Kind for a call-start rejection, which arrives as plain text (the native preflight refuses before any state event). */
export function micErrorKindFromMessage(text: string): CallErrorKind | undefined {
  if (text.startsWith("Microphone access denied")) return "mic_denied";
  if (text.startsWith("Microphone access is restricted")) return "mic_restricted";
  if (text.startsWith("No sound from ")) return "mic_silent";
  return undefined;
}
export type EngineState = "idle" | "listening" | "speech" | "transcribing" | "paused" | "error";
export const SEND_DELAY_MS = 700;
/** Detector-driven (duplex) calls: the message goes out this long after the END OF VOICED AUDIO when the pending text is complete (ends in . ? !). */
export const SEND_AFTER_SPEECH_MS = 3000;
/** ... and this long when the pending text sounds unfinished (no terminal punctuation, a trailing continuation mark, or a dangling word). */
export const SEND_AFTER_UNFINISHED_MS = 5500;
/** The send never fires sooner than this after the transcript arrived (a late transcript still gets a beat for more speech to start). */
const SEND_MIN_AFTER_TRANSCRIPT_MS = 300;
/** While speech is open or a segment is still being transcribed the send is deferred; this is how often that is re-checked. */
const SEND_DEFER_POLL_MS = 250;
/** The phone detector ends a recording after this much silence; used only when the native event does not say how long ago the last voiced audio was. */
const DETECTOR_SILENCE_MS = 1000;
/** Smart-turn decision (the native end-of-turn model reported `turnComplete`): a finished turn goes out this long after the end of voiced audio ... */
export const SEND_AFTER_COMPLETE_MS = 800;
/** ... an unfinished one (model says < 0.5, or a trailing continuation mark / filler word) this long. */
export const SEND_AFTER_INCOMPLETE_MS = 3000;
/** Smart-turn: the send never fires sooner than this after the transcript arrived when the turn is complete (unfinished turns keep SEND_MIN_AFTER_TRANSCRIPT_MS). */
const SEND_MIN_AFTER_TRANSCRIPT_COMPLETE_MS = 150;
/** Smart-turn backstop: open speech / an in-flight transcription may defer the send at most this long beyond max(fire time, last transcript) for a complete turn (a dropped segment releases the hold much sooner) ... */
export const COMPLETE_HOLD_MS = 20_000;
/** ... and this long for an unfinished one; then the message goes out anyway (background noise on the phone opens fake "speech"). */
export const UNFINISHED_HOLD_MS = 8000;
const TURN_MODEL_UNAVAILABLE_NOTICE = "Turn detection is unavailable, so replies will be slower.";
/** A preserved Just listen session older than this is not restored as a live mode. */
export const LISTEN_SESSION_EXPIRY_MS = 10 * 60_000;
/** Send in Just listen waits this long without engine progress for the last speech to land, then sends what it has. */
const LISTEN_SEND_WAIT_MS = 8000;
const LISTEN_SEND_MAX_MS = 30_000;
/** Quiet (no speech, nothing transcribing) must hold this long before a deferred Send goes out. */
const LISTEN_SETTLE_MS = 300;
/** Two Just listen toggles for the same call closer than this are one tap delivered twice: the second is ignored. */
export const LISTEN_TOGGLE_COALESCE_MS = 400;
/** How long after a non-user end a preserved Just listen session may pick the call up again by itself (connection blips can be long, a recreated controller is immediate). */
const LISTEN_RESUME_AFTER_CONNECTION_MS = 120_000;
const LISTEN_RESUME_AFTER_TEARDOWN_MS = 3_000;
export const LISTEN_NOTES_KEPT_NOTICE = "Your Just listen notes were kept, not sent";
/** Why a call ended. Only "user" is the person hanging up; every other reason is the app tearing the call down and must never submit anything. */
export type CallEndReason = "user" | "connection" | "thread_change" | "teardown";
/**
 * Just listen sessions that outlive the controller, keyed by the call's thread id (the controller's recoveryKey; a controller without one gets a private key).
 * An entry exists exactly while a session is unsent: the mode is on and `buffer` is the ordered transcript so far.
 * Cleared only by a completed Send, by the hand-off of the notes to the composer draft, or by an empty user hangup. A different key never sees it.
 */
type ListenSession = { buffer: string[]; endReason?: CallEndReason; endedAt?: number; /** Last time the buffer changed. */ updatedAt?: number; /** Older than LISTEN_SESSION_EXPIRY_MS at a begin(): its notes are kept for the user but it is no longer a live mode and no longer blocks sends. */ expired?: boolean };
const listenSessions = new Map<string, ListenSession>();
const lastListenToggle = new Map<string, { at: number; source: string | null }>();
let listenInstanceSeq = 0;
export const peekListenSession = (key: string): Readonly<ListenSession> | undefined => listenSessions.get(key);
/** Tests only. */
export function clearListenSessions() { listenSessions.clear(); lastListenToggle.clear(); }
/** Words and phrases a thought does not end on. The first list is also unfinished with a trailing . ! ? (fillers the model punctuates as a sentence). */
const FILLER_ENDINGS = /\b(?:and|or|but|because|although|unless|including|the|an|my|your|our|their|to|with|for|that is|which is|let me think|how do I put it|um|uh)[.!?]*\s*$/iu;
const DANGLING_ENDINGS = /(?:^|[^\p{L}\p{N}])((?:because of|such as|in order to|as well as|so that|[’']?cause|cuz|so|that|which|who|whose|where|when|while|since|if|as|than|then|of|in|on|at|by|from|into|about|a|this|these|those|his|her|its|can|could|will|would|should|is|are|was|were|be|have|has|not|also|plus))\s*$/iu;
const COMPLETE_ENDING = /[.?!]["'”’)\]]*\s*$/u;
/** Why the pending text is (not) finished. `complete` = it ends in . ? ! (optionally followed by a closing quote or bracket). */
export function classifyPending(text: string): { complete: boolean; rule: string } {
  const t = text.trim();
  if (/(?:[,;:…—–-]|\.{3})["'”’)\]]*\s*$/u.test(t)) return { complete: false, rule: "continuation_mark" };
  const filler = FILLER_ENDINGS.exec(t);
  if (filler) return { complete: false, rule: `filler_word:${filler[0].replace(/[.!?\s]+$/u, "").toLowerCase()}` };
  if (!COMPLETE_ENDING.test(t)) {
    const dangling = DANGLING_ENDINGS.exec(t);
    return { complete: false, rule: dangling ? `trailing_word:${dangling[1].toLowerCase()}` : "no_terminal_punctuation" };
  }
  return { complete: true, rule: "terminal_punctuation" };
}

export type StandbyEventState = "waiting" | "awake" | "off" | "suspended";
export type CallEvent =
  | { type: "control"; control: "mute" | "listenOnly"; tap: number; target: boolean; startedAt: number }
  | { type: "level"; level: number }
  | { type: "state"; state: EngineState; error?: string; errorKind?: CallErrorKind }
  | { type: "speech-start"; confirmedAtMs?: number }
  /** `turnComplete`: probability 0..1 that the speaker FINISHED their turn (native end-of-turn model). `null` = the model failed; `undefined` = an older host that does not send it. */
  | { type: "segment"; text: string; turnComplete?: number | null; /** Phone: this transcript is of a voice barge-in recording (the user spoke over the reply). */ bargeIn?: true }
  /** The user's speech segment just ended and will be transcribed and sent (phone transport; the desktop engine's `speech` -> `transcribing` state change is the same signal). */
  | { type: "segment-end"; /** Phone: this segment is a voice barge-in recording. */ bargeIn?: true; /** How long before this event the last voiced audio ended (the phone detector's own measure). Absent: the detector's 1.0 s silence is assumed. */ msSinceVoiced?: number }
  /** Phone transport: a transcription that was started for a `segment-end` finished WITHOUT producing a `segment` (empty text, or it failed). */
  | { type: "segment-dropped"; /** Phone: the dropped transcription was a voice barge-in recording (a false alarm). */ bargeIn?: true }
  /** Phone Standby Mode: the ONE command of a wake, as on-device recognized text containing only the words after "Hey Freddy". No audio is ever sent for it. Never logged beyond its length. */
  | { type: "standby-command"; text: string }
  /** Phone transport blocked a recording that must not exist in Standby Mode (nothing was transcribed or uploaded); the controller shows it loudly. */
  | { type: "standby-blocked"; reason: string }
  /** Phone Standby Mode (native on-device wake word): `waiting` = audio stays on the phone until "Hey Freddy", `awake` = one command is being recorded, `suspended` = muted / audio route lost, `off` = native turned it off (`reason` says why). */
  | { type: "standby"; /** Held failure (state off): native closed the mic; nothing resumes until the user taps the mic. */ held?: boolean; state: StandbyEventState; /** Machine enum (off: user|hangup|unavailable|failed; suspended: muted|interrupted|paused; waiting: command|timeout|empty|reply; awake: live|repeat). Never shown. */ reason?: string; /** Human message, only on failures. */ error?: string }
  /** Phone voice barge-in (native keeps an echo-cancelled mic open during a reply and PAUSES the reply itself when the user speaks over it). */
  | { type: "barge-in"; state: "armed"; mode: "voice_processing" | "plain"; route?: string }
  | { type: "barge-in"; state: "unavailable"; reason: string; route?: string }
  | { type: "barge-in"; state: "triggered"; level?: number; floor?: number; msSinceOnset?: number; pausedMs?: number }
  | { type: "barge-in"; state: "resumed" | "abandoned"; reason?: string }
  /** Phone: what the native shell did with a `playSentChime` request (`turn` echoes the request). `path` is the capture/playback path it played on. */
  | { type: "chime"; state: "played" | "skipped" | "failed"; turn?: string; reason?: string; error?: string; mode?: string; route?: string; chimeMs?: number }
  /** Transient hint from the engine: a segment was dropped as empty/hallucinated, or the 60 s force cut fired. */
  | { type: "notice"; kind: "skipped" | "forced_cut" | "half_duplex" | "dictionary"; message?: string; /** Why a segment was dropped (desktop engine): "quiet" = near-silent audio. */ reason?: string }
  /** Phone shell: the audio session was interrupted (`began`), the shell got the mic back (`recovered`), or its own retries ran out (`unrecovered`, `error` says why). */
  | { type: "interruption"; state: "began" | "recovered" | "unrecovered"; error?: string; reason?: string }
  | { type: "tts-start"; utterance?: string }
  | { type: "tts-end"; utterance?: string }
  /** Local voice: full engine/setup status after any change. */
  | { type: "local-status"; status: LocalVoiceStatus }
  /** Local voice: error/warn from the on-device engine. */
  | { type: "local-notice"; level: "error" | "warn"; code: string; message: string }
  /** Local voice: the host helper's per-chunk playback report. */
  | { type: "local-played"; played: LocalPlayed }
  /** A satellite `SpeechOutput` event (only used when `CallIo.speech` is set). */
  | { type: "speech"; event: SpeechEvent };

/** A file picked during the call (the native composer's own tmp copy; only its description crosses to JS). */
export type CallFile = { path: string; name: string; mime: string; bytes: number };
/** A pending call attachment as the call panel shows it. */
export type CallAttachmentView = CallFile & { state: "uploading" | "ready" | "failed"; progress?: number; error?: string };
/** A turn that is ready while a pending attachment is still uploading waits at most this long for it, then goes without it. */
export const ATTACH_WAIT_MS = 20_000;
type PendingAttachment = CallFile & { state: "uploading" | "ready" | "failed"; progress?: number; error?: string; uploaded?: Attachment; /** The 20 s wait already ran out for this file: never hold another turn for it. */ slowReported?: boolean; attempt: number };

export type CallIo = {
  duplex?: boolean;
  /** Uses duplex endpoint timing, but hands audio from capture to playback for the complete reply. */
  pauseMicForPlayback?: boolean;
  /** How long the detector's silence is before it ends a segment; assumed when `segment-end` lacks `msSinceVoiced`. Default DETECTOR_SILENCE_MS. */
  detectorSilenceMs?: number;
  start(): Promise<void>;
  stop(): Promise<void>;
  setListening(listening: boolean, tap?: number, hold?: boolean): Promise<void>;
  speak(text: string): Promise<void>;
  stopSpeaking(): Promise<void>;
  /** Phone voice barge-in: resumes the reply the native player paused when the user spoke over it (a false alarm). Abandoning uses `stopSpeaking`. */
  bargeInResume?(reason: string): Promise<void>;
  /**
   * Phone: plays the "your message was sent" chime NATIVELY, locally, on the call's own audio path (the echo-cancelled engine's chime node, or a native player on the legacy path).
   * Resolves as soon as the shell has accepted the request (never when the sound ends) and the shell reports the outcome with a `chime` event. When this exists the
   * controller does NOT play the WebKit acknowledgement cue at segment end: the confirmed-send chime replaces it, so a call has exactly one such sound.
   */
  playSentChime?(turn: string): Promise<void>;
  /** Phone Standby Mode: asks the native shell to switch the on-device wake word on/off for the live call. Rejects with the reason when it cannot (permission, unsupported route, no call). Absent: Standby Mode does not exist for this transport. */
  setStandby?(on: boolean): Promise<void>;
  /** Phone: tells native BEFORE `start` whether the call starts in Standby Mode (`on`) or normally (`off`, so native never inherits stale arming). Rejection aborts the call start. */
  armStandby?(on: boolean): Promise<void>;
  /** Phone: drops the transport's standby guard state; called when the call ends, before unsubscribing. */
  resetStandby?(): void;
  /** Subscribes to backend events; resolves to an unsubscribe function. */
  listen(handler: (event: CallEvent) => void): Promise<() => void>;
  /** On-device speech (desktop only). Absent on the phone companion / web. */
  local?: LocalSpeechIo;
  /** Satellite speech (phone, tablet, satellite Mac). When set it replaces `local`, and the transport's own tts-start/tts-end events are ignored. */
  speech?: SpeechOutput;
};
/** Extra per-send data. `focus`: the screen focus snapshot taken when the user started speaking this utterance (Master Chief calls). */
export type CallSendOptions = { focus?: CallFocusWire };
/** What the call needs from the thread it is attached to. Read through a getter so it is always the latest render's. */
export type CallThread = {
  isBusy(): boolean;
  /** The app's existing Stop action for the thread. */
  stopTurn(): Promise<void>;
  /** The app's existing send path: steers into a running turn, otherwise queues/launches. Resolves with how the text was delivered when the host knows. Rejects on failure. */
  sendText(text: string, attachments?: Attachment[], options?: CallSendOptions): Promise<CallDelivery | void>;
  /**
   * What the calling device has on screen right now (Master Chief calls only). On CallThread rather than CallIo because it describes the thread the call
   * is attached to and is read through the same latest-render getter as the rest. Absent: nothing is sent and the host treats focus as not reported.
   */
  macCommander?: boolean;
  getFocus?(): CallFocus | null;
  /** Uploads one picked file to the Mac now, through the composer's own upload path. Absent: this call cannot carry attachments. */
  uploadAttachment?(file: CallFile, onProgress: (percent: number) => void): Promise<Attachment>;
  /** Deletes the tmp copies of files that were removed, sent or abandoned (the composer's own cleanup). */
  discardAttachments?(files: CallFile[]): void | Promise<void>;
  /** Best-effort: delete still-queued messages carrying the live-call instruction once the call is over. */
  purgeVoiceQueue?(): Promise<void>;
};
/** `failed` is the thread's error text while its status is "failed" (set by the call's host view); absent otherwise. */
export type ThreadView = { busy: boolean; messages: { id: string; role: string; text: string }[]; failed?: string };
/** The `ThreadView.failed` value for a thread: its error while the status is "failed". */
export const threadFailure = (thread?: { status: string; error?: string | null } | null): string | undefined =>
  thread?.status === "failed" ? thread.error?.trim() || "The agent turn failed." : undefined;
const LIMIT_PATTERN = /usage limit|quota|rate limit|429|limit reached/i;
const LIMIT_LINE = "Your model hit its limit. Switch model in the composer and keep talking.";
/** What the call says (and shows) when the agent's turn failed. */
export function failureLine(error: string): string {
  if (LIMIT_PATTERN.test(error)) return LIMIT_LINE;
  const reason = (error.split("\n").find(l => l.trim()) ?? error).trim().replace(/\s+/g, " ");
  return `The agent hit an error: ${reason.length > 160 ? `${reason.slice(0, 157)}...` : reason}`;
}
export type CallSnapshot = {
  muteTap?: number; listenTap?: number; micRetry?: boolean;
  levels?: number[];
  active: boolean; engine: EngineState; error: string | null; /** Machine-readable kind of `error` when the native side knows it (mic problems). */ errorKind?: CallErrorKind; pending: string;
  failed?: string;
  /** Short transient line ("Didn't catch that"); cleared automatically. */
  notice?: string | null;
  spokenMessageId?: string; speaking: boolean; muted: boolean; speak: boolean; mode: CallMode;
  /** Progress of the latest submitted utterance, including the gap before a host snapshot arrives. */
  response?: "thinking" | "responding";
  /** The companion outbox has reported a delivery problem for the current utterance. */
  deliveryIssue?: boolean;
  /** Local voice model is loading: silence is expected. */
  voiceLoading?: boolean;
  /** Sticky info line for the whole call, e.g. "Using device voice: …". */
  voiceNotice?: string | null;
  /** True when this call can speak replies on a satellite and the Speak toggle applies. */
  speakable?: boolean;
  /** Standby Mode is available for this call (phone transport only). */
  standbyAvailable?: boolean;
  /** Standby Mode is on (the persisted choice while no call is live): audio stays on the phone until "Hey Freddy". */
  standby?: boolean;
  /** Native wake-word state while Standby Mode is on: waiting for "Hey Freddy", recording one command, or suspended (muted / route lost). null before native reports. */
  standbyState?: "waiting" | "awake" | "suspended" | null;
  /** Native heard the wake word but could not capture the command safely (awake + reason "repeat"): the user must say it again. */
  standbyRepeat?: boolean;
  /** Native went back to waiting because it did not catch a wake (waiting + reason "not_caught"): a brief line, cleared by the next standby event. */
  standbyNotCaught?: boolean;
  /** "Acknowledgement sound" setting (persisted); read live when a segment ends. */
  ackCue?: boolean;
  /** Epoch ms when the call began; null while no call is active. */
  startedAt: number | null;
  /** "Just listen": speech is transcribed and buffered, nothing is sent and Freddy stays quiet until it is switched off. */
  listenOnly?: boolean;
  /** Words buffered so far while listening only. */
  listenWords?: number;
  /** Tail of the buffered transcript (one line) while listening only. */
  listenPreview?: string;
  /** Just listen was switched off (Send) but the last speech is still being heard/transcribed: it joins the one message, then it goes out. */
  listenSending?: boolean;
  /** Files picked during the call that go with the next turn (chips in the call panel). */
  attachments?: CallAttachmentView[];
  /** A turn is ready but waits for a pending upload (the status caption says "Attaching…"). */
  attaching?: boolean;
  /** Last attachment problem (upload failed, wait ran out); shown in the call's error row until dismissed. */
  attachmentError?: string | null;
  /** Phone voice barge-in works for this call (native reported `armed`): the mic stays open through replies and speaking over one interrupts it. */
  bargeInArmed?: boolean;
  /** The user spoke over the reply: it is paused natively and waits for the verdict (real speech or false alarm). */
  bargeInPending?: boolean;
  /** Master Chief calls: the focus locked when the user started speaking the utterance that has not been sent yet; null/absent between utterances. */
  windowSharing?: WindowStatus;
  focusLocked?: CallFocus | null;
};
/** Sees each transcribed segment first; 'consume' keeps it away from the thread (used by the dashboard command center). */
export type SegmentInterceptor = (text: string) => "consume" | "pass";
/** `local` is set by the hook from the Local voice setting only; legacy stored prefs never enable speech. */
export type CallPrefs = { speak: boolean; mode: CallMode; local?: boolean };

const PREFS_KEY = "freddai.voiceCall.prefs";
export function loadCallPrefs(): CallPrefs {
  // Calls are continuous local dictation into chat. Legacy spoken/interrupt
  // preferences must not enable remote speech or stop an in-flight agent turn.
  return { speak: false, mode: "queue" };
}
const SPEAK_KEY = "freddai.call.speak";
/** The persisted "Speak replies" choice for every call (host and satellite): speak unless the user turned it off. Separate from the legacy prefs above. */
export function loadCallSpeak(): boolean {
  try { return localStorage.getItem(SPEAK_KEY) !== "false"; } catch { return true; }
}
const STANDBY_KEY = "freddai.call.standby";
/** The persisted Standby Mode choice (phone calls only): off unless the user turned it on. */
export function loadCallStandby(): boolean {
  try { return localStorage.getItem(STANDBY_KEY) === "true"; } catch { return false; }
}
export function saveCallStandby(standby: boolean) {
  try { localStorage.setItem(STANDBY_KEY, String(standby)); } catch (error) { console.error("voice_call.standby_pref_save_failed", error); }
}
export function saveCallSpeak(speak: boolean) {
  try { localStorage.setItem(SPEAK_KEY, String(speak)); } catch (error) { console.error("voice_call.speak_pref_save_failed", error); }
}
/** Initial speak flag for a host (non-satellite) call: with Local voice the persisted choice decides, otherwise the caller's prefs. */
export function initialHostSpeak(baseSpeak: boolean, local: boolean, persisted: boolean): boolean {
  return local ? persisted : baseSpeak;
}
export function saveCallPrefs(prefs: CallPrefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (error) { console.error("voice_call.prefs_save_failed", error); }
}

// The webview console is not persisted on desktop: send every voice line to native.log (`ev=voice_ui`), best effort, host app only.
setVoiceLogSink(line => {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  try { void Promise.resolve(invoke("voice_log", { line })).catch(() => {}); } catch { /* best effort */ }
});

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const TAG = "<voice-call>";
/** Same wrapper as a normal turn, plus a note that this message is one long uninterrupted dictation. */
const LONG_DICTATION_SUFFIX = VOICE_CALL_SUFFIX.replace("Live voice call.", "Live voice call. This message is one long uninterrupted dictation, transcribed verbatim: answer it as a whole.");
const NOTICE_MS = 4000;
export const STANDBY_NOT_CAUGHT_LINE = "Didn't catch that — say “Hey Freddy” again";
const LOCAL_PREFIX = "Local voice: ";
const LOCAL_NOT_SET_UP = `${LOCAL_PREFIX}not set up — open Voice settings`;
type LocalReply = {
  utterance: string; target: string; stream: SpokenStream; seq: number; started: boolean; failed: boolean; cancelled?: boolean; tail: Promise<void>; firstTextAt: number;
  /** Playback hold: which awaited step is pending, whether the mic pause was acknowledged, and the gate the speech output waits on. */
  step?: "mic_pause" | "cue_wait" | "released"; micPaused?: boolean; gate?: { pending: boolean; settle(go: boolean): void; fail(error: unknown): void };
  /** Synthesis progress reported by the speech output (epoch ms), the first audible audio, and the hold bound. */
  requestedAt?: number; audioReadyAt?: number; startedAt?: number; forcedReleaseAt?: number; holdTimer?: ReturnType<typeof setTimeout>;
  /** Every chunk handed to the voice for this utterance, in order (a false interruption re-speaks from the interrupted one), and how many the host reported as played. */
  chunks?: SpokenChunk[]; played?: number;
  /** The first utterance of a reply that was resumed after a false interruption: its resumes are counted under this id. */
  lineage?: string;
};
/** What a speech onset suspended until its segment resolves (see `VoiceCallController.onset`). */
type InterruptedItem = { reply: LocalReply; from: number; open: boolean };
type Onset = {
  at: number; count: number;
  /** The awaited reply that was suspended, restored when the onset turns out to be noise. */
  awaited: { baseline: string | null } | null;
  watch: { superseded: boolean } | null; watchWasSuperseded: boolean;
  /** Replies that were playing when the onset stopped playback (null: nothing to resume, or the user's own text was sent meanwhile). */
  interrupted: { at: number; items: InterruptedItem[] } | null;
  stopped: boolean;
  settle: ReturnType<typeof setTimeout> | null; cap: ReturnType<typeof setTimeout> | null;
};
/** After the engine reports it is quiet again, wait this long for a late transcript before an unanswered onset counts as noise. */
export const ONSET_SETTLE_MS = 500;
/** An onset that never resolves (engine stuck) is treated as noise after this long, loudly. */
export const ONSET_MAX_MS = 75_000;
/** A reply interrupted by noise is resumed at most this many times. */
export const MAX_FALSE_RESUMES = 2;
const FALSE_INTERRUPTION_NOTICE = "Reply was interrupted by background noise";
/** Two cues closer than this are the same segment reported twice. */
const CUE_DEDUPE_MS = 600;
/** The mic stays closed this long after the cue ends, so its tail is not heard as speech. */
const CUE_MIC_TAIL_MS = 150;
const SKIPPED_NOTICE = "Didn't catch that";
const QUIET_NOTICE = "Ignored quiet audio";
/** After the last live utterance ends the mic stays closed this long, so the tail of the voice (still in the output device buffer) is not heard as speech. */
export const MIC_REOPEN_DELAY_MS = 250;
/** Watchdog: `speaking` with nothing queued, nothing in flight and no new speakable text for this long is a stuck playback phase. */
export const PLAYBACK_STUCK_MS = 3000;
/** The microphone pause that must precede a reply's audio is not acknowledged after this long: the reply is abandoned and the mic reopened. */
export const MIC_PAUSE_TIMEOUT_MS = 3000;
/** Voice barge-in: after the barge-in recording ended, the paused reply resumes if no transcript verdict arrived within this long. */
export const BARGE_IN_VERDICT_MS = 4000;
/** Voice barge-in: the paused reply resumes if the user's speech never ended (no barge-in `segment-end`) within this long. */
export const BARGE_IN_NO_SEGMENT_MS = 15000;
const BARGE_IN_UNAVAILABLE_NOTICE = "Voice interrupt is off on this audio route. Tap to interrupt.";
/** Reply hold bounds (satellite output): no synthesis request within `REPLY_NO_REQUEST_MS` of the reply's creation, no playback within `REPLY_AFTER_READY_MS` of its first audio being ready,
 *  no audio back within `REPLY_SYNTH_MAX_MS` of the request, or no playback within `REPLY_AFTER_RELEASE_MS` of a forced release: `voice_reply_hold_timeout`. */
export const REPLY_NO_REQUEST_MS = 8000;
export const REPLY_AFTER_READY_MS = 4000;
export const REPLY_SYNTH_MAX_MS = 20000;
export const REPLY_AFTER_RELEASE_MS = 4000;
/** Watchdog: an utterance is open, the spoken block is closed, and nothing was requested, played or reported by the voice for this long. */
export const OPEN_UTTERANCE_IDLE_MS = 10000;
const FORCED_CUT_NOTICE = "Couldn't hear a pause, sent anyway";
/** Shown (sticky, in the call's error line) only after every bounded recovery attempt failed. */
export const MIC_INTERRUPTED_MESSAGE = "Microphone was interrupted. Tap the mic to resume.";
/** Delay before each of the bounded mic-recovery attempts (first one is immediate). */
export const MIC_RECOVERY_DELAYS_MS = [0, 500, 1500] as const;

/** The one shared empty list: an empty attachment set never allocates. */
const EMPTY_ATTACHMENT_VIEWS: CallAttachmentView[] = [];
const sameAttachmentView = (a: CallAttachmentView, b: CallAttachmentView) =>
  a.path === b.path && a.name === b.name && a.mime === b.mime && a.bytes === b.bytes && a.state === b.state && a.progress === b.progress && a.error === b.error;
/** Maps the pending attachments to views, returning `previous` itself when nothing visible changed. */
export function stableAttachmentViews(previous: CallAttachmentView[], attachments: readonly PendingAttachment[]): CallAttachmentView[] {
  if (attachments.length === 0) return EMPTY_ATTACHMENT_VIEWS;
  const next = attachments.map(({ path, name, mime, bytes, state, progress, error }) => ({ path, name, mime, bytes, state, progress, error }));
  return next.length === previous.length && next.every((view, i) => sameAttachmentView(view, previous[i])) ? previous : next;
}

export class VoiceCallController {
  private s: CallSnapshot;
  private get keepsMicDuringPlayback() { return !!this.io.duplex && !this.io.pauseMicForPlayback; }
  private get holdsReplyDuringSpeech() { return this.io.pauseMicForPlayback && this.s.mode === "queue"; }
  /** Voice barge-in armed for this call (native `barge-in armed`): the mic stays open through replies. */
  private bargeInArmed = false;
  private bargeInNotified = false;
  /** A barge-in is waiting for its verdict; the reply is paused natively meanwhile. */
  private bargeIn: { at: number; ended: boolean; noSegment: ReturnType<typeof setTimeout> | null; verdict: ReturnType<typeof setTimeout> | null } | null = null;
  private listeners = new Set<() => void>();
  private pendingParts: string[] = [];
  /** Screen focus locked at the first speech start of the utterance being collected (cleared when it is sent, discarded or the call ends). */
  private readonly callWindow = new CallWindow(windowSharing => this.set({ windowSharing }));
  setWindowSharing(on: boolean) {
    if (!on) this.callWindow.disable();
    else if (this.s.active && this.getThread().macCommander && !this.s.windowSharing?.pending && !this.s.windowSharing?.enabled)
      return this.callWindow.enable();
  }
  private focusStart: CallFocus | null = null;
  /** The speech-start focus of an utterance whose send failed: it stays attached to the unsent text until a resend delivers it, so a retry still means the ORIGINAL "this one". */
  private failedFocus: CallFocus | null = null;
  private failedParts: string[] = [];
  /** How many of the pending parts a Retry tap just moved out of failedParts (read once by the flush it triggers, for the log). */
  private retryParts = 0;
  /** Files picked during the call. They go with the next turn the controller sends (never trigger one) and clear once that send succeeded. */
  private attachments: PendingAttachment[] = [];
  private attachmentError: string | null = null;
  /** True while a ready turn waits for an upload (at most ATTACH_WAIT_MS). */
  private attachHold = false;
  private uploadWaiters = new Set<() => void>();
  /** Attachments handed to a send that has not settled yet. */
  private sendingNow = new Set<PendingAttachment>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private unlisten: (() => void) | null = null;
  private generation = 0;
  private sendTail: Promise<unknown> = Promise.resolve();
  private view: ThreadView = { busy: false, messages: [] };
  private engineError: string | null = null;
  private engineErrorKind: CallErrorKind | undefined;
  private actionErrorKind: CallErrorKind | undefined;
  private micReady = false;
  private micChangePending = false;
  private actionError: string | null = null;
  /** Local voice errors stay until the next successful speech or the end of the call. */
  private localError: string | null = null;
  private local: boolean;
  private localReady = true;
  private reply: LocalReply | null = null;
  private replyCount = 0;
  /** Set when a spoken-reply message was sent; `baseline` is the last tagged user message before it. */
  private awaiting: { baseline: string | null } | null = null;
  /** A speech onset whose segment has not resolved yet (provisional: noise until real text arrives). Duplex, non-Just-listen calls only. */
  private onset: Onset | null = null;
  private onsetStopping = false;
  /** Replies that have handed a chunk to the voice and not ended (utterance -> reply), the resumes per reply lineage, and the last requested stop. */
  private startedReplies = new Map<string, LocalReply>();
  private resumeCounts = new Map<string, number>();
  private lastStop: Promise<void> = Promise.resolve();
  /** A stop was requested and the voice has not finished: whatever ends playback now ends it as "interrupted". */
  private stopping = false;
  /** Set on every send. The baseline keeps previous replies and failures from affecting this turn. */
  private turnWatch: { firstText?: boolean; baseline: string | null; superseded: boolean; responding: boolean } | null = null;
  private voiceNotice: string | null = null;
  private unlistenSpeech: (() => void) | null = null;
  /** Ack cue: when the last one was played / ends, the pending mic-resume timer and the pending "wait for the cue tail" before speech. */
  private lastCueAt = 0;
  private cueEndsAt = 0;
  private cueResume: ReturnType<typeof setTimeout> | null = null;
  private cueWait: { timer: ReturnType<typeof setTimeout>; resolve: () => void } | null = null;
  /** Epoch ms when the user's last turn was handed to the thread (timing logs). */
  private turnSentAt = 0;
  /** The last voice turn that was handed to the thread and has not been confirmed (acknowledged by the Mac) yet, for the native sent chime. */
  private chimeTurn: { id: string; sentAt: number; endOfVoiceAt: number | null } | null = null;
  /** Outbox ids already confirmed (duplicate confirmations never chime twice). */
  private confirmedSends = new Set<string>();
  /** A chime request waiting for the shell's `chime` event; the watchdog reports it loudly when none arrives. */
  private chimeAwaiting: { turn: string; fields: Record<string, unknown>; timer: ReturnType<typeof setTimeout> } | null = null;
  private lastTtsEndAt = 0;
  /** Utterances handed to the speech engine whose `end` has not arrived yet; the call keeps speaking (mic closed) until all have ended. */
  private live = new Map<string, string>();
  /** Assistant messages whose `<spoken>` block was closed and handed to the voice this turn: message id -> text offset after the closing tag. A later `<spoken>` block (after that offset) is spoken as a new utterance. */
  private spokenDone = new Map<string, number>();
  /** Queued speak/finish calls on the current replies that have not settled (a synth request may be in flight). */
  private replyOps = 0;
  private lastReplyActivity = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private playing?: string;
  /** Replies that have a live utterance (hold bound + progress), and the utterances whose first audio was heard. */
  private replies = new Map<string, LocalReply>();
  private audible = new Set<string>();
  private lastSpeechEventAt = 0;
  /** "Just listen": transcribed segments collected in order, sent as ONE message when it is switched off or the call ends. */
  private listenOnly = false;
  private listenBuffer: string[] = [];
  /** Send was pressed while speech was in progress / a transcription was in flight: suppression still applies until the engine settles, then ONE message goes out. */
  private listenSending = false;
  private listenSendTimer: ReturnType<typeof setTimeout> | null = null;
  private listenSendStartedAt = 0;
  private listenSettleTimer: ReturnType<typeof setTimeout> | null = null;
  /** speech-start seen without its segment-end yet. */
  private speechOpen = false;
  /** Phone transport: segment-end seen whose transcription has not produced a `segment` / `segment-dropped` yet. */
  private transcribeInFlight = 0;
  /** Phone transport: one entry per `segment-end` whose transcript has not arrived yet (FIFO): when the user actually stopped, and when we heard about it. */
  private segmentEnds: { voiceEndAt: number; heardAt: number }[] = [];
  /** Timing of the segment whose transcript is being handled right now. */
  private arrivedSegment: { voiceEndAt: number | null; latencyMs: number | null } = { voiceEndAt: null, latencyMs: null };
  /** End of voiced audio of the newest segment in the pending message, and when its transcript arrived. */
  private pendingVoiceEndAt: number | null = null;
  private lastTranscriptAt = 0;
  /** `turnComplete` of the LAST pending segment (undefined: host does not send it, null: the model failed). */
  private pendingTurnComplete: number | null | undefined = undefined;
  /** voice_turn_model_missing is logged (and the model-failed notice shown) once per call. */
  private turnModelMissingReported = false;
  /** Smart-turn: a segment was dropped (skipped / empty) while this turn was pending, so open speech and in-flight transcription no longer hold it. Cleared when a new segment is accepted. */
  private holdReleased = false;
  /** A `segment-end` event arrived for the speech currently open (phone transport); the desktop engine never sends one. */
  private segmentEndSignalled = false;
  /** The send is currently deferred (speech open / transcription in flight); logged once per deferral. */
  private deferLogged = false;
  /** What JS last asked of the mic. An engine `paused` while this is true is not ours: the OS interrupted the mic. */
  private wantListening = true;
  private recovering = false;
  /** Set only when every bounded recovery attempt failed; cleared when the engine listens again or the user taps the mic. */
  private micError: string | null = null;

  /** Key of this call's Just listen session in the store that outlives the controller. */
  private readonly sessionKey: string;
  /** Receives the unsent Just listen notes when the user hangs up: put them in the thread's composer draft. Return false when it could not. */
  listenNotesSink?: (text: string) => boolean | void;
  private listenSubmission = 0;
  /** Spoken "Freddy, just listen" / "okay, now you can go" commands (voiceCommands.ts). */
  private voiceGate = new ListenVoiceGate();

  constructor(private io: CallIo, private getThread: () => CallThread, prefs: CallPrefs, private delayMs = SEND_DELAY_MS, private getInterceptor: () => SegmentInterceptor | undefined = () => undefined, private recoveryKey?: string) {
    this.sessionKey = recoveryKey ? `thread:${recoveryKey}` : `instance:${++listenInstanceSeq}`;
    if (recoveryKey) {
      try { const saved: unknown = JSON.parse(localStorage.getItem(`freddai.voiceCall.unsent.${recoveryKey}`) || "[]"); if (Array.isArray(saved)) this.failedParts = saved.filter((v): v is string => typeof v === "string"); } catch (error) { console.warn("voice_call.recovery_read_failed", error); }
    }
    // A satellite SpeechOutput takes the place of the host's raw local commands.
    if (io.speech) this.io = { ...io, local: localIoFromSpeech(io.speech) };
    this.local = !!prefs.local && !!this.io.local;
    if (prefs.local && !this.io.local) this.localError = `${LOCAL_PREFIX}not available in this app`;
    this.s = { failed: this.failedParts.join("\n\n"), active: false, engine: "idle", error: null, pending: "", speaking: false, muted: false, speak: prefs.speak, speakable: !!io.speech, mode: prefs.mode, startedAt: null, ackCue: loadAckCue(), bargeInArmed: false, bargeInPending: false, standbyAvailable: !!io.setStandby, standby: !!io.setStandby && loadCallStandby(), standbyState: null };
  }

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = () => this.s;

  cancelPendingResponse() {
    if (!this.turnWatch) return;
    this.turnWatch = null;
    this.awaiting = null;
    this.forgetSuspended("cancel_pending_response");
    this.set({});
  }

  private set(patch: Partial<CallSnapshot>) {
    const next = { ...this.s, ...patch };
    const response = next.active && this.turnWatch ? this.turnWatch.responding ? "responding" : "thinking" : undefined;
    this.s = { ...next, micRetry: !!this.micError, response, pending: this.pendingParts.join(" "), failed: this.failedParts.join("\n\n"), error: this.actionError ?? this.engineError ?? this.localError ?? this.micError, errorKind: this.actionError ? this.actionErrorKind : this.engineError ? this.engineErrorKind : undefined, voiceNotice: this.voiceNotice, ...this.listenFields(), attachments: this.attachmentViews(), attaching: this.attachHold, attachmentError: this.attachmentError, bargeInArmed: this.bargeInArmed, bargeInPending: !!this.bargeIn, focusLocked: this.focusStart };
    this.listeners.forEach(fn => fn());
  }

  // MARK: attachments picked during the call

  private lastAttachmentViews: CallAttachmentView[] = EMPTY_ATTACHMENT_VIEWS;
  /** Same array instance while the attachment data is unchanged: `set()` runs ~25x/s for mic levels and a fresh array each time re-fired the native call-state effect. */
  private attachmentViews(): CallAttachmentView[] {
    return (this.lastAttachmentViews = stableAttachmentViews(this.lastAttachmentViews, this.attachments));
  }
  private unfinishedUploads() { return this.attachments.filter(a => a.state === "uploading"); }
  private notifyUploads() { for (const waiter of [...this.uploadWaiters]) waiter(); }

  /** Adds files the user picked during the call and starts uploading each one now. Never sends anything by itself. */
  attachFiles(files: CallFile[]) {
    if (!this.s.active) { voiceLog("call.attachment_ignored", { reason: "call_inactive", files: files.length }); return; }
    for (const file of files) {
      if (this.attachments.some(a => a.path === file.path)) continue;
      const entry: PendingAttachment = { ...file, state: "uploading", progress: 0, attempt: 0 };
      this.attachments.push(entry);
      this.startUpload(entry);
    }
    this.set({});
  }

  private startUpload(entry: PendingAttachment) {
    const thread = this.getThread();
    const attempt = ++entry.attempt, startedAt = Date.now();
    entry.state = "uploading"; entry.progress = 0; entry.error = undefined;
    voiceLog("call.attachment_upload_started", { name: entry.name, bytes: entry.bytes, mime: entry.mime, attempt });
    const failed = (error: unknown) => {
      if (entry.attempt !== attempt || !this.attachments.includes(entry)) return;
      entry.state = "failed"; entry.error = message(error);
      this.attachmentError = `Couldn't upload ${entry.name}: ${entry.error}. Tap the file to retry, or remove it.`;
      voiceLog("call.attachment_upload_failed", { name: entry.name, bytes: entry.bytes, attempt, error: entry.error, ms: Date.now() - startedAt });
      this.set({}); this.notifyUploads();
    };
    if (!thread.uploadAttachment) { failed(new Error("this call cannot attach files")); return; }
    thread.uploadAttachment({ path: entry.path, name: entry.name, mime: entry.mime, bytes: entry.bytes }, percent => {
      if (entry.attempt !== attempt || entry.state !== "uploading") return;
      entry.progress = percent; this.set({});
    }).then(uploaded => {
      if (entry.attempt !== attempt || !this.attachments.includes(entry)) return;
      entry.uploaded = uploaded; entry.state = "ready"; entry.progress = 100;
      voiceLog("call.attachment_upload_ok", { name: entry.name, bytes: entry.bytes, attempt, id: uploaded.id, ms: Date.now() - startedAt });
      this.set({}); this.notifyUploads();
    }, failed);
  }

  /** Remove (x) on a chip: the file will not be sent; its tmp copy goes. */
  removeAttachment(path: string) {
    const entry = this.attachments.find(a => a.path === path);
    if (!entry) return;
    this.attachments = this.attachments.filter(a => a !== entry);
    entry.attempt++; // a still-running upload no longer counts
    if (!this.attachments.some(a => a.state === "failed")) this.attachmentError = null;
    voiceLog("call.attachment_removed", { name: entry.name, state: entry.state });
    this.discardFiles([entry]);
    this.set({}); this.notifyUploads();
  }

  retryAttachment(path: string) {
    const entry = this.attachments.find(a => a.path === path);
    if (!entry || entry.state === "uploading") return;
    this.attachmentError = null; entry.slowReported = false;
    this.startUpload(entry);
    this.set({});
  }

  private discardFiles(files: CallFile[]) {
    if (!files.length) return;
    try { void Promise.resolve(this.getThread().discardAttachments?.(files.map(({ path, name, mime, bytes }) => ({ path, name, mime, bytes })))).catch(error => console.warn(JSON.stringify({ event: "call.attachment_discard_failed", error: message(error) }))); }
    catch (error) { console.warn(JSON.stringify({ event: "call.attachment_discard_failed", error: message(error) })); }
  }

  private waitForUploads(ms: number) {
    return new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => { if (timer) clearTimeout(timer); this.uploadWaiters.delete(check); resolve(); };
      const check = () => { if (!this.unfinishedUploads().length) done(); };
      timer = setTimeout(done, ms);
      this.uploadWaiters.add(check);
      check();
    });
  }
  private listenFields(): Pick<CallSnapshot, "listenOnly" | "listenWords" | "listenPreview" | "listenSending"> {
    if (!this.listenOnly) return { listenOnly: false, listenWords: 0, listenPreview: "", listenSending: false };
    const text = this.listenBuffer.join(" ");
    const words = text.split(/\s+/).filter(Boolean).length;
    return { listenOnly: true, listenSending: this.listenSending, listenWords: words, listenPreview: text.length > 90 ? `…${text.slice(-89).trimStart()}` : text };
  }
  private fail(where: string, error: unknown) {
    console.error(JSON.stringify({ event: "voice_call.error", where, error: message(error) }));
    this.actionError = `${where}: ${message(error)}`;
    this.actionErrorKind = micErrorKindFromMessage(message(error));
    this.set({});
  }
  private run(where: string, work: Promise<unknown>) { return work.catch(error => this.fail(where, error)); }

  async begin() {
    if (this.s.active) return;
    const token = ++this.generation;
    // Utterance ids restart with every call: the output must forget ids an earlier call had stopped, or a new reply with the same id is silently dropped.
    this.io.speech?.beginCall?.();
    this.actionError = null; this.engineError = null;
    this.micReady = false; this.micChangePending = false;
    this.wantListening = true; this.recovering = false; this.micError = null;
    this.localReady = true;
    this.turnModelMissingReported = false;
    this.bargeInArmed = false; this.bargeInNotified = false; this.bargeIn = null;
    this.resetListen();
    const expiredNotice = this.restoreListenSession();
    this.set({ active: true, windowSharing: this.getThread().macCommander ? { enabled: false } : undefined, engine: "idle", muteTap: undefined, listenTap: undefined, muted: false, startedAt: Date.now(), ackCue: loadAckCue(), standbyAvailable: !!this.io.setStandby, standby: !!this.io.setStandby && loadCallStandby() && !this.listenOnly, standbyState: null });
    if (expiredNotice) this.showNotice(expiredNotice);
    primeAckCue(); // the call-start gesture lets the cue play later, without one
    try {
      const off = await this.io.listen(event => this.handle(event));
      if (token !== this.generation) { off(); return; }
      this.unlisten = off;
      this.unlistenSpeech = this.io.speech?.subscribe(event => this.handle({ type: "speech", event })) ?? null;
      // Fail closed: a saved Standby choice with a transport that cannot arm it BEFORE start never starts recording first.
      if (this.s.standby && !this.io.armStandby) { this.set({ standby: false, standbyState: null }); throw new Error("this call cannot arm Standby Mode before it starts, so it was not started. Turn Standby off to call normally"); }
      if (this.io.armStandby) {
        try { await this.io.armStandby(!!this.s.standby); }
        catch (error) { voiceLog("voice_standby_arm_rejected", { error: message(error) }); this.set({ standby: false, standbyState: null }); throw error; }
        if (token !== this.generation) return;
      }
      await this.io.start();
      if (token !== this.generation) return;
      this.micReady = true;
      // The saved Standby Mode choice applies to every new call (a restored Just listen session wins: the two are exclusive).
      if (this.s.muted || this.s.muteTap) void this.changeListening(!this.s.muted, this.s.muteTap);
      if (this.local && this.s.speak) void this.prepareLocal(token);
    } catch (error) {
      if (token !== this.generation) return;
      await this.io.stop().catch(() => {});
      this.fail("Could not start the call", error);
    }
  }

  /** Local voice at call start: refuse loudly when not set up, otherwise load the model now so the first reply is not delayed. */
  private async prepareLocal(token: number) {
    const local = this.io.local!;
    try {
      const status = await local.status();
      if (token !== this.generation) return;
      if (status.setup !== "ready" || !status.voice) {
        this.localReady = false;
        this.localError = LOCAL_NOT_SET_UP;
        console.warn(JSON.stringify({ event: "voice_call.local_not_ready", setup: status.setup, voice: !!status.voice }));
        this.set({});
        return;
      }
      this.set({ voiceLoading: status.engine !== "ready" });
      await local.warm();
      if (token !== this.generation) return;
      this.set({ voiceLoading: false });
    } catch (error) {
      if (token !== this.generation) return;
      this.set({ voiceLoading: false });
      this.failLocal("warm", error);
    }
  }

  private failLocal(where: string, error: unknown) {
    console.error(JSON.stringify({ event: "voice_call.local_error", where, error: message(error) }));
    this.localError = `${LOCAL_PREFIX}${message(error)}`;
    this.set({});
  }

  async end(reason: CallEndReason = "user") {
    if (!this.s.active) return;
    this.generation++;
    if (this.s.windowSharing) this.callWindow.disable();
    this.releaseHeldVoice(); // a wake word held for a command that never came is ordinary speech
    let keptNotice: string | null = null;
    if (this.listenSending) this.finishListenSend(); // Send was already pressed: that explicit Send completes now.
    else if (this.listenOnly) keptNotice = this.holdListenSession(reason); // never submitted by an end, whatever the reason
    else void this.flush("hangup"); // normal mode: deliver already-transcribed speech even if hangup beats the bundling timer
    this.clearTimer();
    if (this.noticeTimer) { clearTimeout(this.noticeTimer); this.noticeTimer = null; }
    this.cancelReopen();
    this.pendingParts = [];
    this.callWindow.discard(); this.focusStart = null;
    let abandoned = 0;
    if (reason === "user" || reason === "thread_change") {
      // The user ended the call: files picked but never sent are not carried into anything. Say so by name in the log and, below, in the notice.
      const unsent = this.attachments.filter(a => !(a.state === "ready" && a.uploaded && this.sendingNow.has(a)));
      abandoned = unsent.length;
      if (unsent.length) voiceLog("call.attachment_discarded", { reason, files: unsent.map(a => ({ name: a.name, state: a.state })) });
      for (const entry of this.attachments) entry.attempt++;
      this.discardFiles(this.attachments);
      this.attachments = []; this.attachmentError = null; this.attachHold = false;
      this.notifyUploads();
    }
    this.endBargeIn("call_end");
    this.bargeInArmed = false;
    this.resetListen();
    this.awaiting = null; this.turnWatch = null;
    this.dropOnset();
    this.resumeCounts.clear(); this.startedReplies.clear(); this.stopping = false;
    this.chimeTurn = null; this.confirmedSends.clear();
    if (this.chimeAwaiting) { clearTimeout(this.chimeAwaiting.timer); this.chimeAwaiting = null; }
    this.cancelCue();
    if (this.cueResume) { clearTimeout(this.cueResume); this.cueResume = null; }
    this.reply = null;
    this.live.clear();
    this.spokenDone.clear();
    this.disarmWatchdog();
    this.localError = null;
    this.micError = null;
    this.voiceNotice = null;
    this.unlisten?.(); this.unlisten = null;
    this.unlistenSpeech?.(); this.unlistenSpeech = null;
    if (abandoned && !keptNotice) keptNotice = `${abandoned} attached ${abandoned === 1 ? "file was" : "files were"} not sent`;
    // Hangup: nothing more goes to native about standby (it tears down with the call); the saved choice stays for the next call.
    if (this.standbyNoteTimer) { clearTimeout(this.standbyNoteTimer); this.standbyNoteTimer = null; }
    this.io.resetStandby?.(); this.standbyHeld = false; this.standbyParts.clear();
    this.set({ active: false, speaking: false, engine: "idle", startedAt: null, notice: keptNotice, voiceLoading: false, standbyState: null, standbyRepeat: false, standbyNotCaught: false });
    // With local voice the call only ever talks to the local engine: stop it and free the helper's memory.
    const local = this.local ? this.io.local : undefined;
    const results = await Promise.allSettled([this.io.stop(), local ? local.stop().then(() => local.release()) : this.io.stopSpeaking()]);
    for (const r of results) if (r.status === "rejected") console.error(JSON.stringify({ event: "voice_call.end_failed", error: message(r.reason) }));
    try { await this.getThread().purgeVoiceQueue?.(); } catch (error) { console.warn(JSON.stringify({ event: "voice_call.queue_purge_failed", error: message(error) })); }
  }

  setSpeak(speak: boolean) {
    if (this.io.speech) {
      // Satellite Speak toggle: persisted on its own key; turning it off silences the current reply and suppresses the voice suffix.
      saveCallSpeak(speak);
      this.set({ speak });
      if (!speak) {
        this.awaiting = null; this.forgetSuspended("speak_off"); this.cancelCue(); this.reply = null;
        void this.io.speech.stop().catch(error => this.fail("Could not stop speaking", error));
        this.finishSpeaking("interrupted");
      } else if (this.s.active) void this.prepareLocal(this.generation);
      return;
    }
    saveCallSpeak(speak);
    if (!speak) { this.awaiting = null; this.forgetSuspended("speak_off"); this.stopSpeaking(); }
    this.set({ speak }); saveCallPrefs({ speak, mode: this.s.mode });
    if (speak && this.local && this.s.active) void this.prepareLocal(this.generation);
  }
  /** The "Acknowledgement sound" setting: persisted, takes effect at the next segment end. */
  setAckCue(on: boolean) { saveAckCue(on); this.set({ ackCue: on }); }
  setMode(mode: CallMode) { this.set({ mode }); saveCallPrefs({ speak: this.s.speak, mode }); }
  retryFailed() {
    if (!this.failedParts.length) return;
    this.pendingParts.unshift(...this.failedParts);
    this.retryParts = this.failedParts.length;
    this.failedParts = [];
    this.actionError = null;
    this.clearTimer();
    void this.flush("retry_unsent");
  }
  dismissError() { this.actionError = null; this.engineError = null; this.attachmentError = null; this.set({}); }

  /** Moves the just-listen buffer into the outgoing text (through the segment interceptor, once, as a whole). Returns false when nothing remains to send. */
  private moveListenToPending(): boolean {
    const text = this.listenBuffer.join(" ").trim();
    this.listenBuffer = [];
    if (!text) return false;
    if (this.getInterceptor()?.(text) === "consume") return false;
    this.pendingParts.push(text);
    return true;
  }

  /**
   * Standby Mode (phone only): audio stays on the phone until the user says "Hey Freddy" (detected natively); then ONE command is recorded and the call returns to standby.
   * The choice is saved and applies to every new call. While no call is live it only changes the saved choice. Turning it on turns Just listen off (which sends its notes, as any switch off does).
   */
  setStandby(on: boolean) {
    if (!this.io.setStandby) { voiceLog("voice_standby_unavailable", { on }); return; }
    if (on === !!this.s.standby) return;
    if (on && this.listenOnly) this.setListenOnly(false, "standby");
    saveCallStandby(on);
    this.set({ standby: on, standbyState: null });
    if (this.s.active) void this.sendStandby(on, "user");
  }
  toggleStandby() { this.setStandby(!this.s.standby); }

  /** Switches standby off because something else took over (Just listen): saved off, told to native, no error UI. */
  private turnStandbyOff(source: string) {
    saveCallStandby(false);
    this.set({ standby: false, standbyState: null });
    if (this.s.active) void this.sendStandby(false, source);
  }

  /** Asks native to switch standby on/off. A rejection (no speech permission, unsupported route, ...) is shown in the call's error row and standby goes back off. */
  private async sendStandby(on: boolean, source: string) {
    const token = this.generation;
    voiceLog("voice_standby_request", { on, source });
    try { await this.io.setStandby!(on); }
    catch (error) {
      if (token !== this.generation) return;
      // Transient: the saved choice stays (only native's `unavailable` clears it); this call goes back to normal listening and the error is shown.
      voiceLog("voice_standby_rejected", { on, source, error: message(error) });
      this.set({ standby: false, standbyState: null });
      this.fail("Standby mode", error);
    }
  }

  private onStandbyEvent(event: Extract<CallEvent, { type: "standby" }>) {
    voiceLog("voice_standby_state", { state: event.state, reason: event.reason ?? null, wanted: !!this.s.standby });
    if (event.state === "off") {
      this.set({ standby: false, standbyState: null, standbyRepeat: false });
      // Only `unavailable` (this device/route cannot do standby) clears the saved choice; a plain failure keeps it for the next call. user/hangup are silent.
      if (event.reason === "unavailable") saveCallStandby(false);
      if (event.held) {
        // Native closed the mic: show why, put the call in its muted UI state and resume nothing by itself. The user's mic tap sends `resume` (normal mode).
        this.standbyHeld = true;
        this.set({ muted: true, levels: [] });
        this.fail("Standby mode", new Error(`${event.error ?? "Standby stopped"}. Mic is off — tap the mic to talk normally`));
      } else if (event.error) this.fail("Standby mode turned off", event.error);
      return;
    }
    // A late state after the user switched it off must not bring it back.
    if (!this.s.standby) { voiceLog("voice_standby_event_ignored", { state: event.state }); return; }
    const notCaught = event.state === "waiting" && event.reason === "not_caught";
    if (this.standbyNoteTimer) { clearTimeout(this.standbyNoteTimer); this.standbyNoteTimer = null; }
    if (this.s.standbyNotCaught && !notCaught) this.set({ notice: null });
    this.set({ standbyState: event.state, standbyRepeat: event.state === "awake" && event.reason === "repeat", standbyNotCaught: notCaught });
    if (notCaught) {
      this.showNotice(STANDBY_NOT_CAUGHT_LINE);
      this.standbyNoteTimer = setTimeout(() => { this.standbyNoteTimer = null; this.set({ standbyNotCaught: false }); }, NOTICE_MS);
    }
  }
  private standbyNoteTimer: ReturnType<typeof setTimeout> | null = null;
  /** Native closed the mic after a failed standby; cleared by the user's mic tap. */
  private standbyHeld = false;
  /** Texts that came from a standby-command: never written to a log, also when they are resent from failedParts. */
  private standbyParts = new Set<string>();

  /** The one command recorded after "Hey Freddy": drop the wake phrase and send what is left right away (native is already back in standby). */
  private onStandbyCommand(raw: string) {
    const command = stripWakePhrase(raw);
    voiceLog("voice_standby_command", { chars: raw.trim().length, submitted: command.length > 0 });
    if (!command) { if (!this.pendingParts.length && this.transcribeInFlight === 0) this.clearFocus(); return; }
    if (this.getInterceptor()?.(command) === "consume") { if (!this.pendingParts.length) this.clearFocus(); return; }
    if (!this.focusStart && !this.pendingParts.length) this.lockFocus("first_segment");
    this.clearTimer();
    this.standbyParts.add(command);
    this.pendingParts.push(command);
    this.pendingTurnComplete = 1;
    this.holdReleased = false;
    this.pendingVoiceEndAt = Date.now();
    this.lastTranscriptAt = Date.now();
    this.set({});
    void this.flush("standby_command");
  }

  /**
   * "Just listen" switch. ON: keep transcribing but send nothing and stay silent; each segment is buffered in order.
   * OFF: the whole buffer goes out as one message (raw dictation, no summarising) and the call carries on as usual; an empty buffer sends nothing.
   */
  setListenOnly(on: boolean, source?: string) {
    if (!this.s.active) return;
    if (!on && this.listenSending) { voiceLog("voice_listen_only", { on: false, source: source ?? null, reason: "send", ignored: "already_sending", ...this.engineActivity() }); return; }
    if (on === this.listenOnly) return;
    if (on) {
      // Standby Mode and Just listen are exclusive: Just listen wins and the wake word is switched off (and stays off).
      if (this.s.standby) this.turnStandbyOff("listen_only");
      const cleared = { timerArmed: !!this.timer, pendingParts: this.pendingParts.length, awaitedReply: !!this.awaiting || !!this.reply, ttsStopped: this.s.speaking, ...this.engineActivity() };
      // Anything already waiting for the pause timer belongs to the same stretch of speech.
      this.clearTimer();
      this.listenBuffer = this.pendingParts.splice(0);
      this.callWindow.discard(); this.focusStart = null;
      this.pendingTurnComplete = undefined;
      this.listenOnly = true;
      this.syncListenSession();
      this.awaiting = null; this.turnWatch = null;
      this.dropOnset();
      this.cancelCue();
      if (this.s.speaking) this.stopSpeaking();
      voiceLog("voice_listen_only", { on: true, source: source ?? null, reason: "user_toggle", buffered: this.listenBuffer.length, cleared });
      this.set({});
      return;
    }
    // Send. Speech still being said, or a segment still being transcribed, belongs in this message: wait for it (bounded), then send once.
    if (!this.engineSettled()) {
      this.listenSending = true;
      this.listenSendStartedAt = Date.now();
      voiceLog("voice_listen_only", { on: false, source: source ?? null, reason: "send", deferred: true, buffered: this.listenBuffer.length, ...this.engineActivity() });
      this.armListenSendTimer();
      this.set({});
      return;
    }
    voiceLog("voice_listen_only", { on: false, source: source ?? null, reason: "send", deferred: false, buffered: this.listenBuffer.length });
    this.finishListenSend();
  }

  private engineActivity() { return { engine: this.s.engine, speechOpen: this.speechOpen, transcribeInFlight: this.transcribeInFlight }; }
  private engineSettled() { return !this.speechOpen && this.transcribeInFlight === 0 && this.s.engine !== "speech" && this.s.engine !== "transcribing"; }
  private resetListen() {
    this.listenOnly = false; this.listenBuffer = []; this.listenSending = false; this.voiceGate.reset();
    if (this.listenSendTimer) { clearTimeout(this.listenSendTimer); this.listenSendTimer = null; }
    if (this.listenSettleTimer) { clearTimeout(this.listenSettleTimer); this.listenSettleTimer = null; }
    this.speechOpen = false; this.transcribeInFlight = 0; this.segmentEnds = []; this.pendingVoiceEndAt = null; this.pendingTurnComplete = undefined; this.holdReleased = false; this.deferLogged = false;
  }
  /** Safety limit: resolves after LISTEN_SEND_WAIT_MS without engine progress, never beyond LISTEN_SEND_MAX_MS in total. */
  private armListenSendTimer() {
    if (this.listenSendTimer) clearTimeout(this.listenSendTimer);
    const left = this.listenSendStartedAt + LISTEN_SEND_MAX_MS - Date.now();
    this.listenSendTimer = setTimeout(() => {
      this.listenSendTimer = null;
      if (!this.listenSending) return;
      voiceLog("voice_listen_send_timeout", { waitedMs: Date.now() - this.listenSendStartedAt, buffered: this.listenBuffer.length, ...this.engineActivity() });
      this.finishListenSend();
    }, Math.max(0, Math.min(LISTEN_SEND_WAIT_MS, left)));
  }
  /** Engine progress while sending: the safety wait starts over, and once nothing is in flight the one message goes out. */
  private listenSendProgress(progress: boolean) {
    if (!this.listenSending) return;
    if (!this.engineSettled()) {
      if (this.listenSettleTimer) { clearTimeout(this.listenSettleTimer); this.listenSettleTimer = null; }
      if (progress) this.armListenSendTimer();
      return;
    }
    // The phone reports "listening again" a moment before the segment-end of the utterance that just closed: confirm the quiet before sending.
    if (this.listenSettleTimer) return;
    this.listenSettleTimer = setTimeout(() => {
      this.listenSettleTimer = null;
      if (this.listenSending && this.engineSettled()) this.finishListenSend();
    }, LISTEN_SETTLE_MS);
  }
  /** Leaves Just listen: the buffer goes out as ONE message (empty sends nothing) and the call is back to normal turns. */
  private finishListenSend() {
    const deferred = this.listenSending;
    this.listenSending = false;
    if (this.listenSendTimer) { clearTimeout(this.listenSendTimer); this.listenSendTimer = null; }
    if (this.listenSettleTimer) { clearTimeout(this.listenSettleTimer); this.listenSettleTimer = null; }
    this.listenOnly = false;
    listenSessions.delete(this.sessionKey); // the explicit Send is the only thing that ends a session by submitting it
    const segments = this.listenBuffer.length;
    const sent = this.moveListenToPending();
    const submissionId = `listen-${Date.now().toString(36)}-${++this.listenSubmission}`;
    voiceLog("voice_listen_send", { sending: sent, segments, parts: segments, deferred, waitedMs: deferred ? Date.now() - this.listenSendStartedAt : 0, chars: this.pendingParts.join(" ").length, submissionId });
    this.set({});
    if (sent) void this.flush("listen_only_send", submissionId);
  }

  /** The one entry point for the call's Just listen control. A second delivery of the same tap (two events, two listeners) must not undo the first. */
  toggleListenOnly(source?: string) {
    if (!this.s.active) return; // an idle controller must not swallow a tap that belongs to the call that is live
    const now = Date.now();
    const last = lastListenToggle.get(this.sessionKey);
    if (last && now - last.at < LISTEN_TOGGLE_COALESCE_MS) {
      voiceLog("voice_listen_only_duplicate_ignored", { source: source ?? null, previousSource: last.source, gapMs: now - last.at, on: this.listenOnly });
      return;
    }
    lastListenToggle.set(this.sessionKey, { at: now, source: source ?? null });
    this.setListenOnly(!this.listenOnly, source);
  }

  /** Mirrors the live session into the store that outlives the controller. */
  private syncListenSession() {
    if (this.listenOnly) listenSessions.set(this.sessionKey, { buffer: [...this.listenBuffer], updatedAt: Date.now() });
  }
  /**
   * begin(): a session left by a non-user end (or a controller recreation) comes back with the mode on and the buffer intact, unless it is older than
   * LISTEN_SESSION_EXPIRY_MS: then its text goes to the composer draft (never submitted) or, without a draft sink, stays kept with the visible notice. Returns that notice.
   */
  private restoreListenSession(): string | null {
    const kept = listenSessions.get(this.sessionKey);
    if (!kept) return null;
    const ageMs = Date.now() - (kept.endedAt ?? kept.updatedAt ?? Date.now());
    if (ageMs > LISTEN_SESSION_EXPIRY_MS) {
      const text = kept.buffer.join(" ").trim();
      const fields = { ageMs, parts: kept.buffer.length, chars: text.length, afterEnd: kept.endReason ?? null };
      if (!text) { listenSessions.delete(this.sessionKey); voiceLog("voice_listen_session_expired", { ...fields, outcome: "dropped_empty" }); return null; }
      let handed = false;
      try { handed = !!this.listenNotesSink && this.listenNotesSink(text) !== false; } catch (error) { console.error(JSON.stringify({ event: "voice_listen_handoff_failed", error: message(error) })); }
      if (handed) { listenSessions.delete(this.sessionKey); voiceLog("voice_listen_session_expired", { ...fields, outcome: "handoff_to_composer_draft" }); return null; }
      listenSessions.set(this.sessionKey, { ...kept, expired: true });
      console.error(JSON.stringify({ event: "voice_listen_handoff_unavailable", ...fields, expired: true }));
      voiceLog("voice_listen_session_expired", { ...fields, outcome: "kept_no_composer_sink" });
      return LISTEN_NOTES_KEPT_NOTICE;
    }
    this.listenOnly = true;
    this.listenBuffer = [...kept.buffer];
    listenSessions.set(this.sessionKey, { buffer: [...kept.buffer], updatedAt: kept.updatedAt });
    voiceLog("voice_listen_session_restored", { parts: kept.buffer.length, chars: kept.buffer.join(" ").length, afterEnd: kept.endReason ?? null, ageMs: kept.endedAt ? Date.now() - kept.endedAt : null });
    return null;
  }
  /** A preserved session that still holds the call in Just listen (an expired one only keeps its notes). */
  private liveListenSession(): ListenSession | undefined {
    const kept = listenSessions.get(this.sessionKey);
    return kept && !kept.expired ? kept : undefined;
  }
  /** True when a non-user end left a session that should pick the call up again by itself (the connection came back, or the controller was just recreated). */
  canResumeListen(): boolean {
    if (this.s.active) return false;
    const kept = listenSessions.get(this.sessionKey);
    if (!kept?.endedAt) return false;
    const age = Date.now() - kept.endedAt;
    return (kept.endReason === "connection" && age <= LISTEN_RESUME_AFTER_CONNECTION_MS) || (kept.endReason === "teardown" && age <= LISTEN_RESUME_AFTER_TEARDOWN_MS);
  }
  hasListenSession(): boolean { return listenSessions.has(this.sessionKey); }
  /**
   * The call ended with Just listen on. Nothing is submitted, ever, by an end.
   * Non-user ends keep the session (mode on, buffer) for the next begin(). The user's hangup hands the notes to the composer draft; when that is
   * not possible the session is kept and the user is told. Returns the notice to show, if any.
   */
  private holdListenSession(reason: CallEndReason): string | null {
    const text = this.listenBuffer.join(" ").trim();
    const parts = this.listenBuffer.length;
    if (reason !== "user") {
      listenSessions.set(this.sessionKey, { buffer: [...this.listenBuffer], endReason: reason, endedAt: Date.now(), updatedAt: Date.now() });
      voiceLog("voice_listen_session_preserved", { reason, parts, chars: text.length });
      return null;
    }
    if (!text) { listenSessions.delete(this.sessionKey); voiceLog("voice_listen_session_dropped", { reason, parts, chars: 0 }); return null; }
    let handed = false;
    try { handed = !!this.listenNotesSink && this.listenNotesSink(text) !== false; } catch (error) { console.error(JSON.stringify({ event: "voice_listen_handoff_failed", error: message(error) })); }
    if (handed) {
      listenSessions.delete(this.sessionKey);
      voiceLog("voice_listen_handoff", { to: "composer_draft", parts, chars: text.length });
      return null;
    }
    listenSessions.set(this.sessionKey, { buffer: [...this.listenBuffer], endReason: "user", endedAt: Date.now(), updatedAt: Date.now() });
    console.error(JSON.stringify({ event: "voice_listen_handoff_unavailable", parts, chars: text.length }));
    voiceLog("voice_listen_session_preserved", { reason, parts, chars: text.length, kept: "no_composer_sink" });
    return LISTEN_NOTES_KEPT_NOTICE;
  }

  // Native taps are absolute, scoped to this call. Unlike a generic toggle, a newer
  // user mute must take effect even while an earlier resume is awaiting its reply.
  private nativeControl(event: Extract<CallEvent, { type: "control" }>) {
    if (event.startedAt !== this.s.startedAt) return;
    const { tap, target } = event;
    if (event.control === "listenOnly") {
      if (tap <= (this.s.listenTap ?? 0)) return;
      this.setListenOnly(target, "native");
      this.set({ listenTap: tap });
      return;
    }
    if (tap <= (this.s.muteTap ?? 0)) return;
    this.micError = null;
    this.applyMute(target, tap);
  }

  toggleMute() {
    if (!this.s.active || this.micChangePending) return;
    // The mic tap after a held standby failure: back to normal listening (native `resume`), the standby error is done with.
    if (this.standbyHeld && this.s.muted) { this.standbyHeld = false; this.actionError = null; }
    // The mic is down after an interruption and the automatic recovery gave up: tapping it retries instead of muting.
    if (this.micError) { this.micError = null; this.set({}); voiceLog("voice_recovery_user_tap", this.micState()); void this.recoverMic("user_tap"); return; }
    this.applyMute(!this.s.muted);
  }

  private applyMute(muted: boolean, tap?: number) {
    if (muted && this.bargeIn) { this.endBargeIn("muted"); void this.resumeBargeIn("muted"); }
    this.cancelReopen();
    const cueHoldingMic = this.cueResume !== null;
    if (this.cueResume) { clearTimeout(this.cueResume); this.cueResume = null; }
    this.set({ muted, levels: [], ...(tap ? { muteTap: tap } : {}) });
    const hold = !muted && !this.keepsMicDuringPlayback && !this.bargeInArmed && (this.s.speaking || cueHoldingMic);
    if (this.micReady && (!hold || tap)) void this.changeListening(!muted, tap, hold);
  }

  private async changeListening(on: boolean, tap?: number, hold = false) {
    const token = this.generation;
    this.micChangePending = true;
    try {
      await this.listen(on && !hold, "mute_toggle", tap, hold);
    } catch (error) {
      if (token !== this.generation || (tap && tap !== this.s.muteTap)) return;
      // A native mute already closed capture synchronously. An IPC failure cannot undo it.
      this.set({ muted: !!tap || on });
      this.fail(on ? "Could not resume the microphone" : "Could not pause the microphone", error);
    } finally {
      if (token === this.generation && (!tap || tap === this.s.muteTap)) this.micChangePending = false;
    }
  }

  stopReadingMessage() {
    if (!this.keepsMicDuringPlayback || !this.local) { this.stopSpeaking(); return; }
    const id = this.playing ?? this.live.keys().next().value;
    if (!id) return;
    if (this.reply?.utterance === id) {
      this.reply.cancelled = true;
      this.reply = null;
      this.awaiting = null;
      this.forgetSuspended("stop_reading");
    }
    this.live.delete(id);
    this.playing = undefined;
    this.set({ spokenMessageId: undefined });
    void this.io.local!.stop(id).then(() => {
      if (!this.live.size) this.finishSpeaking("interrupted");
    }).catch(error => this.fail("Could not stop speaking", error));
  }

  stopSpeaking() {
    if (!this.s.speaking) return;
    // A deliberate stop (button, Esc, barge-in verdict) is final: an unresolved onset must not bring the reply back.
    if (!this.onsetStopping) this.forgetSuspended("stop_speaking");
    this.stopping = true;
    voiceLog("voice_playback_stop_requested", { engine: this.s.engine, utterances: [...this.live.keys()], bargeInPending: !!this.bargeIn });
    // A tap while a barge-in waits for its verdict: the reply is paused natively, so the native player must be told to stop (that also settles its paused promise).
    if (this.bargeIn) { this.endBargeIn("stop_speaking"); void this.io.stopSpeaking().catch(error => this.fail("Could not stop speaking", error)); }
    if (this.local) {
      // Barge-in / Stop / Esc: silence the engine and stop feeding the rest of this reply.
      this.awaiting = null; this.cancelCue(); this.reply = null;
      this.lastStop = this.io.local!.stop().catch(error => this.fail("Could not stop speaking", error)).finally(() => this.finishSpeaking("interrupted"));
      return;
    }
    this.lastStop = this.io.stopSpeaking().catch(error => this.fail("Could not stop speaking", error)).finally(() => this.finishSpeaking("interrupted"));
  }

  handle(event: CallEvent) {
    if (event.type === "speech" || event.type === "tts-start" || event.type === "tts-end" || event.type === "local-status") this.lastSpeechEventAt = Date.now();
    if (!this.s.active) return;
    this.handleEvent(event);
    this.listenSendProgress(event.type === "segment" || event.type === "segment-end" || event.type === "segment-dropped");
  }

  private handleEvent(event: CallEvent) {
    switch (event.type) {
      case "control": this.nativeControl(event); break;
      case "level":
        this.set({ levels: [...(this.s.levels ?? []).slice(-23), this.s.muted || (this.s.speaking && !this.keepsMicDuringPlayback) ? 0 : Math.max(0, Math.min(1, event.level))] });
        break;
      case "state":
        if (event.state !== "speech") this.speechOpen = false;
        this.engineError = event.state === "error" ? event.error || "The voice engine reported an error." : null;
        this.engineErrorKind = event.state === "error" ? event.errorKind : undefined;
        // The phone companion's native call layer only reports "error" after it has torn itself down (mic and audio session released, every later playCallAudio refused).
        // The call is dead there: end it now so no more replies are synthesized for it, and keep the message (engineError survives end()) as the reason.
        if (event.state === "error" && this.io.speech) {
          voiceLog("call.native_terminal_error", { error: this.engineError, ...this.micState() });
          this.set({ speaking: false });
          void this.end("connection");
          return;
        }
        if (event.state === "listening" || event.state === "speech") this.micError = null;
        // The desktop engine's earliest "segment ended, it will be sent" signal is speech -> transcribing.
        if (event.state === "transcribing" && this.s.engine === "speech") {
          // Desktop engine: this change IS the segment end, and the detector's silence had already elapsed by then.
          if (!this.segmentEndSignalled) { const at = Date.now(); this.segmentEnds.push({ voiceEndAt: at - (this.io.detectorSilenceMs ?? DETECTOR_SILENCE_MS), heardAt: at }); }
          this.onSegmentEnd();
        }
        // While the cue holds the mic closed, the engine's own "paused" is not shown (it is not the user's pause).
        if (event.state === "paused" && this.cueResume) break;
        voiceLog("voice_engine_state", { state: event.state, error: event.error ?? null, ...this.micState() });
        this.set({ engine: event.state });
        if (event.state === "paused") this.onEnginePaused();
        if (event.state === "listening" && this.pendingParts.length && (!this.timer || this.modelTurnComplete() !== null)) this.armTurnTimer();
        if (this.awaiting && (event.state === "listening" || (this.holdsReplyDuringSpeech && event.state === "paused" && this.s.muted))) this.observeThread(this.view);
        if (event.state !== "speech" && event.state !== "transcribing") this.scheduleOnsetSettle();
        break;
      case "interruption":
        voiceLog("voice_mic_interruption", { phase: event.state, reason: event.reason ?? null, error: event.error ?? null, ...this.micState() });
        if (event.state === "unrecovered" && this.io.duplex && this.s.active && !this.s.muted && this.wantListening) void this.recoverMic("native_unrecovered");
        break;
      case "standby": this.onStandbyEvent(event); break;
      case "standby-command": this.onStandbyCommand(event.text); break;
      case "standby-blocked":
        voiceLog("standby_blocked_upload", { reason: event.reason });
        this.fail("Standby mode", new Error("Standby blocked an unexpected audio upload"));
        break;
      case "speech-start": if (this.s.standbyState === "waiting") { voiceLog("voice_standby_event_ignored", { state: "speech-start" }); break; } if (!this.s.muted && !(this.s.speaking && this.io.pauseMicForPlayback)) { this.speechOpen = true; this.segmentEndSignalled = false; this.lockFocus("speech_start", event.confirmedAtMs); this.onSpeechStart(); } break;
      case "barge-in": this.onBargeInEvent(event); break;
      case "chime": this.onChimeEvent(event); break;
      case "segment": {
        if (this.transcribeInFlight > 0) this.transcribeInFlight--;
        const ended = this.segmentEnds.shift();
        const now = Date.now();
        this.arrivedSegment = ended ? { voiceEndAt: ended.voiceEndAt, latencyMs: now - ended.heardAt } : { voiceEndAt: null, latencyMs: null };
        // Real speech over the reply: abandon it first, then the text goes through the normal path below and is sent as the next turn.
        if (event.bargeIn && this.bargeIn && event.text.trim()) this.abandonForBargeIn(event.text.trim().length);
        // Real text settles a provisional onset for good; an empty transcript is a rejection like `segment-dropped`.
        if (this.onset) { if (event.text.trim()) this.resolveOnset(true, "segment"); else this.scheduleOnsetSettle(); }
        this.onSegment(event.text, event.turnComplete);
        break;
      }
      case "segment-end": {
        const now = Date.now();
        this.speechOpen = false; this.transcribeInFlight++; this.segmentEndSignalled = true;
        this.segmentEnds.push({ voiceEndAt: now - Math.max(0, event.msSinceVoiced ?? this.io.detectorSilenceMs ?? DETECTOR_SILENCE_MS), heardAt: now });
        if (event.bargeIn && this.bargeIn) this.armBargeInVerdict();
        this.onSegmentEnd();
        break;
      }
      case "segment-dropped": {
        const falseAlarm = !!event.bargeIn && !!this.bargeIn;
        if (falseAlarm) { voiceLog("voice_barge_in_verdict", { verdict: "false_alarm" }); voiceLog("voice_barge_in_false_alarm", this.bargeInFields()); this.endBargeIn("false_alarm", true); }
        if (this.transcribeInFlight > 0) this.transcribeInFlight--;
        this.segmentEnds.shift();
        if (!this.pendingParts.length && this.transcribeInFlight === 0) this.clearFocus();
        this.releaseHold("segment-dropped");
        this.scheduleOnsetSettle();
        if (this.io.duplex && this.pendingParts.length && !this.timer) this.armTurnTimer();
        if (this.holdsReplyDuringSpeech && this.awaiting) this.observeThread(this.view);
        if (falseAlarm) void this.resumeBargeIn("false_alarm");
        break;
      }
      case "local-played": {
        logPlayed(event.played);
        const r = this.startedReplies.get(event.played.utterance);
        if (r) r.played = Math.max(r.played ?? 0, event.played.seq + 1);
        break;
      }
      case "notice":
        if (event.kind === "skipped") { if (event.reason !== "quiet") this.segmentEnds.shift(); // quiet segments never entered "transcribing"
           this.releaseHold(`skipped:${event.reason ?? "unknown"}`); this.scheduleOnsetSettle(); }
        if (event.kind === "dictionary") {
          this.showNotice(event.message || "Voice dictionary couldn't load. Transcripts aren't being corrected (see Settings → Voice).");
        } else if (event.kind === "half_duplex") {
          this.showNotice(event.message || "Echo cancellation unavailable. Use headphones for this call.");
        } else {
          this.showNotice(event.kind === "forced_cut" ? FORCED_CUT_NOTICE : event.reason === "quiet" ? QUIET_NOTICE : SKIPPED_NOTICE);
        }
        break;
      // With a SpeechOutput the output's own events are the only source of speaking state (the device voice's tts events must not end a reply early).
      case "tts-start": if (this.io.speech) break;
        { const id = event.utterance ?? this.live.keys().next().value; if (id) this.audible.add(id); }
        if (event.utterance) {
          if (!this.live.has(event.utterance)) break;
          this.playing = event.utterance;
          this.set({ spokenMessageId: this.live.get(event.utterance) });
        } voiceLog("voice_tts_start", this.micState()); this.cancelReopen(); if (this.local) this.localError = null; this.set({ speaking: true }); break;
      case "tts-end": {
        if (this.io.speech) break;
        // The host engine reports one end per utterance without naming it: the oldest one ended.
        const oldest = event.utterance ?? this.live.keys().next().value;
        if (oldest !== undefined) { this.live.delete(oldest); this.audible.delete(oldest); }
        if (this.playing === oldest) this.playing = undefined;
        if (this.live.size) { voiceLog("voice_finish_speaking_deferred", { stillQueued: [...this.live] }); break; }
        this.finishSpeaking(this.stopping ? "interrupted" : "tts_end");
        break;
      }
      case "speech": this.onSpeechEvent(event.event); break;
      case "local-status":
        if (!this.local || this.io.speech) break;
        if (event.status.engine === "error" && event.status.engineError) this.localError = `${LOCAL_PREFIX}${event.status.engineError}`;
        this.set({ voiceLoading: event.status.engine === "loading" });
        break;
      case "local-notice":
        if (!this.local || this.io.speech) break;
        console.warn(JSON.stringify({ event: "voice_call.local_notice", level: event.level, code: event.code, message: event.message }));
        if (event.level === "error") { this.localError = `${LOCAL_PREFIX}${event.message}`; this.set({}); }
        else this.showNotice(`${LOCAL_PREFIX}${event.message}`);
        break;
    }
  }

  // MARK: voice barge-in (phone): native pauses the reply when the user speaks over it; JS decides real speech (abandon) vs false alarm (resume)

  private bargeInFields() { return { utterances: [...this.live.keys()], replyOpen: !!this.reply, pendingParts: this.pendingParts.length, ...this.micState() }; }

  private onBargeInEvent(event: Extract<CallEvent, { type: "barge-in" }>) {
    switch (event.state) {
      case "armed":
        this.bargeInArmed = true;
        voiceLog("voice_barge_in_armed", { mode: event.mode, route: event.route ?? null });
        this.set({});
        break;
      case "unavailable":
        this.bargeInArmed = false;
        voiceLog("voice_barge_in_unavailable", { reason: event.reason, route: event.route ?? null });
        if (!this.bargeInNotified) { this.bargeInNotified = true; this.showNotice(BARGE_IN_UNAVAILABLE_NOTICE); }
        this.set({});
        break;
      case "triggered": {
        const fields = { level: event.level ?? null, floor: event.floor ?? null, msSinceOnset: event.msSinceOnset ?? null, pausedMs: event.pausedMs ?? null };
        const ignore = !this.s.speaking ? "not_speaking" : this.listenOnly ? "listen_only" : this.s.muted ? "muted" : null;
        if (ignore) {
          voiceLog("voice_barge_in_triggered", { ...fields, ignored: ignore, ...this.bargeInFields() });
          void this.resumeBargeIn(ignore);
          break;
        }
        if (this.bargeIn) { voiceLog("voice_barge_in_triggered", { ...fields, ignored: "already_pending", ...this.bargeInFields() }); break; }
        this.clearTimer();
        this.speechOpen = true; this.segmentEndSignalled = false;
        this.lockFocus("barge_in");
        this.bargeIn = { at: Date.now(), ended: false, noSegment: null, verdict: null };
        this.bargeIn.noSegment = setTimeout(() => {
          if (!this.bargeIn) return;
          voiceLog("voice_barge_in_verdict", { verdict: "timeout", reason: "no_segment_end" });
          this.endBargeIn("no_segment_end", true);
          void this.resumeBargeIn("no_segment_end");
        }, BARGE_IN_NO_SEGMENT_MS);
        this.touchReply();
        voiceLog("voice_barge_in_triggered", { ...fields, ...this.bargeInFields() });
        this.set({});
        break;
      }
      case "resumed":
      case "abandoned":
        voiceLog(event.state === "resumed" ? "voice_barge_in_resumed" : "voice_barge_in_abandoned", { source: "native", reason: event.reason ?? null, pending: !!this.bargeIn });
        if (this.bargeIn) this.endBargeIn(`native_${event.state}`);
        break;
    }
  }

  private armBargeInVerdict() {
    const pending = this.bargeIn;
    if (!pending) return;
    pending.ended = true;
    if (pending.noSegment) { clearTimeout(pending.noSegment); pending.noSegment = null; }
    if (pending.verdict) clearTimeout(pending.verdict);
    pending.verdict = setTimeout(() => {
      if (this.bargeIn !== pending) return;
      voiceLog("voice_barge_in_verdict", { verdict: "timeout", waitedMs: BARGE_IN_VERDICT_MS });
      this.endBargeIn("verdict_timeout", true);
      void this.resumeBargeIn("verdict_timeout");
    }, BARGE_IN_VERDICT_MS);
  }

  /** The pending barge-in is over: cancel its timers and clear the state. `quiet`: the caller already logged the verdict. Does not touch the native player. */
  private endBargeIn(why: string, quiet = false) {
    const pending = this.bargeIn;
    if (!pending) return;
    this.bargeIn = null;
    if (pending.noSegment) clearTimeout(pending.noSegment);
    if (pending.verdict) clearTimeout(pending.verdict);
    // The speech that opened for it never ended (no segment-end): nothing is going to close it.
    if (!pending.ended) this.speechOpen = false;
    if (!quiet) voiceLog("voice_barge_in_cleared", { why, pendingMs: Date.now() - pending.at });
    this.touchReply();
    this.set({});
  }

  /** Resumes the reply the native player paused. A failure is loud and never leaves the call paused: the reply is stopped instead. */
  private async resumeBargeIn(reason: string) {
    voiceLog("voice_barge_in_resumed", { source: "js", reason });
    try {
      if (!this.io.bargeInResume) throw new Error("this audio transport cannot resume a paused reply");
      await this.io.bargeInResume(reason);
    } catch (error) {
      voiceLog("voice_barge_in_resume_failed", { reason, error: message(error) });
      this.fail("Could not resume the reply", error);
      this.stopSpeaking();
      void this.io.stopSpeaking().catch(e => this.fail("Could not stop speaking", e));
    }
  }

  /** The barge-in transcript is real speech: drop the paused reply (JS and native player); the text is then handled as a normal segment. */
  private abandonForBargeIn(chars: number) {
    voiceLog("voice_barge_in_verdict", { verdict: "real", chars });
    voiceLog("voice_barge_in_abandoned", { source: "js", ...this.bargeInFields() });
    this.endBargeIn("real", true);
    if (this.turnWatch) this.turnWatch.superseded = true;
    this.stopSpeaking();
    void this.io.stopSpeaking().catch(error => this.fail("Could not stop speaking", error));
  }

  private onSpeechEvent(event: SpeechEvent) {
    const ours = event.type === "notice" || event.utterance.startsWith("call-");
    if (!ours) return;
    if (event.type === "start" || event.type === "end") voiceLog("voice_speech_event", { type: event.type, utterance: event.utterance, speaking: this.s.speaking, currentReply: this.reply?.utterance ?? null });
    switch (event.type) {
      case "loading": this.set({ voiceLoading: true }); break;
      case "progress": {
        const reply = this.replies.get(event.utterance);
        if (event.stage === "drained") {
          if (reply && this.io.pauseMicForPlayback && this.reply === reply) {
            // Leave room for normal streaming gaps. Only a completed native queue
            // can trigger this, never a slow synthesis or an in-progress sentence.
            setTimeout(() => {
              if (this.reply !== reply || this.stopping || this.bargeIn || reply.failed || reply.cancelled ||
                  !this.live.has(reply.utterance) || reply.seq !== event.seq + 1) return;
              voiceLog("voice_playback_drained", { seq: event.seq, busy: this.view.busy });
              // Retain the parser's consumed position and pending words. Any later
              // continuation starts a new playback and pauses the mic normally.
              this.reply = { utterance: `call-${this.generation}-${++this.replyCount}`, target: reply.target,
                stream: reply.stream, seq: 0, started: false, failed: false, tail: Promise.resolve(), firstTextAt: Date.now() };
              this.finishReply(reply);
            }, 1200);
          }
          break;
        }
        if (reply && event.seq === 0) voiceLog("voice_timing", { phase: "tts_" + event.stage, utterance: event.utterance, at: Date.now() });
        if (reply) { if (event.stage === "requested") reply.requestedAt ??= Date.now(); else reply.audioReadyAt ??= Date.now(); this.armHoldTimer(reply); }
        break;
      }
      case "start": this.audible.add(event.utterance); { const reply = this.replies.get(event.utterance); if (reply) { reply.startedAt = Date.now(); voiceLog("voice_timing", { phase: "playback_start", utterance: event.utterance, at: reply.startedAt }); this.clearHold(reply); } }
        voiceLog("voice_tts_start", this.micState()); this.cancelReopen(); this.localError = null; this.set({ voiceLoading: false, speaking: true }); this.touchReply(); break;
      case "end":
        this.set({ voiceLoading: false });
        { const reply = this.replies.get(event.utterance); if (reply) { this.clearHold(reply); this.replies.delete(event.utterance); } }
        this.audible.delete(event.utterance);
        this.live.delete(event.utterance);
        if (this.live.size) { voiceLog("voice_finish_speaking_deferred", { ended: event.utterance, stillQueued: [...this.live] }); break; }
        this.finishSpeaking(event.interrupted || this.stopping ? "interrupted" : "tts_end");
        break;
      case "notice":
        console.warn(JSON.stringify({ event: "voice_call.speech_notice", level: event.level, code: event.code, message: event.message }));
        if (event.code === "device_voice") { this.voiceNotice = event.message; this.set({}); }
        else if (event.level === "error") { this.localError = event.message; this.set({}); }
        else this.showNotice(event.message);
        break;
    }
  }

  /**
   * The user's speech segment ended and will be sent: play the acknowledgement cue now (not when the reply arrives).
   * Only when this call will speak replies and the setting is on. The engine cannot tell us yet whether the segment turns out
   * empty (that verdict comes after transcription), so a segment that is later dropped still got its cue; the engine already
   * drops coughs and clicks shorter than its minimum speech length before it ever reports a segment.
   * Mic guard: the cue comes out of the same speakers the mic hears, so listening is paused for the cue plus a short tail.
   */
  private onSegmentEnd() {
    if (!this.s.active || this.s.muted || this.s.speaking || this.listenOnly) return;
    // The phone has a native confirmed-send chime (`confirmSent`): the WebKit cue is not played there (WebKit audio during the native call session caused route problems), so there is exactly one such sound.
    if (this.io.playSentChime) return;
    if (!(this.s.speak && (!this.local || this.localReady))) return;
    if (!loadAckCue()) return;
    const now = Date.now();
    if (now - this.lastCueAt < CUE_DEDUPE_MS) return;
    this.lastCueAt = now;
    const played = playAckCue();
    voiceLog("voice_cue_trigger", { played, sinceTurnSentMs: this.turnSentAt ? now - this.turnSentAt : null });
    if (!played) return;
    this.cueEndsAt = now + ACK_CUE_MS;
    if (this.io.duplex) return;
    if (this.cueResume) clearTimeout(this.cueResume);
    void this.run("Could not pause the microphone", this.listen(false, "cue_pause"));
    this.cueResume = setTimeout(() => {
      this.cueResume = null;
      if (this.s.active && !this.s.muted && !this.s.speaking) void this.run("Could not resume the microphone", this.listen(true, "cue_resume"));
    }, ACK_CUE_MS + CUE_MIC_TAIL_MS);
  }

  /**
   * The Mac acknowledged the turn (`outboxId` is the companion outbox entry that carried it): play the native "sent" chime, once per turn, so the wait for the reply is not dead air.
   * Called by the phone host when the outbox entry becomes acknowledged. A failed, timed-out or still-retrying send never reaches here, so it never chimes; a retry that
   * later succeeds does (once). Nothing here awaits anything: the chime is requested fire-and-forget and the reply path is never held for it.
   * Every skip is logged as `voice_sent_chime` with its reason.
   */
  confirmSent(outboxId: string) {
    if (!this.io.playSentChime) return;
    const now = Date.now();
    const turn = this.chimeTurn;
    const fields = (extra: Record<string, unknown>) => ({ turn: turn?.id ?? null, outboxId, sinceEndOfVoiceMs: turn?.endOfVoiceAt != null ? now - turn.endOfVoiceAt : null, sinceSendMs: turn ? now - turn.sentAt : null, ...extra });
    if (this.confirmedSends.has(outboxId)) { voiceLog("voice_sent_chime", fields({ played: false, skipped: "duplicate" })); return; }
    if (!this.s.active) { voiceLog("voice_sent_chime", fields({ played: false, skipped: "call_ended" })); return; } // end() already dropped the turn, so this check comes first
    if (!turn) return; // a confirmation that belongs to no voice turn of this call (an older message): nothing to announce
    this.confirmedSends.add(outboxId);
    this.chimeTurn = null;
    const skip = (reason: string) => voiceLog("voice_sent_chime", fields({ played: false, skipped: reason }));
    if (!this.s.active) return skip("call_ended");
    if (!loadAckCue()) return skip("setting_off");
    if (!this.s.speak) return skip("muted");
    // The reply is already coming (first text arrived, speech is being fed or playing): a chime now would only overlap it.
    if (this.s.speaking || this.reply || this.turnWatch?.responding) return skip("reply_already_starting");
    const request = fields({ played: true });
    const timer = setTimeout(() => {
      if (this.chimeAwaiting?.turn !== turn.id) return;
      this.chimeAwaiting = null;
      console.error(JSON.stringify({ event: "voice_sent_chime", ...request, played: false, skipped: "native_no_reply" }));
      voiceLog("voice_sent_chime", { ...request, played: false, skipped: "native_no_reply" });
    }, 2000);
    this.chimeAwaiting = { turn: turn.id, fields: request, timer };
    // Fire and forget: never awaited, so the reply path cannot be delayed by it.
    void this.io.playSentChime(turn.id).catch(error => {
      if (this.chimeAwaiting?.turn === turn.id) { clearTimeout(this.chimeAwaiting.timer); this.chimeAwaiting = null; }
      console.error(JSON.stringify({ event: "voice_sent_chime", ...request, played: false, skipped: "play_failed", error: message(error) }));
      voiceLog("voice_sent_chime", { ...request, played: false, skipped: "play_failed", error: message(error) });
    });
  }

  /** The shell's report on a chime request. Completes the `voice_sent_chime` line with the route and capture path (or the native skip reason). */
  private onChimeEvent(event: Extract<CallEvent, { type: "chime" }>) {
    const waiting = this.chimeAwaiting;
    if (waiting && (!event.turn || event.turn === waiting.turn)) { clearTimeout(waiting.timer); this.chimeAwaiting = null; }
    const base = waiting && (!event.turn || event.turn === waiting.turn) ? waiting.fields : { turn: event.turn ?? null };
    const native = { route: event.route ?? null, path: event.mode ?? null, chimeMs: event.chimeMs ?? null };
    if (event.state === "played") voiceLog("voice_sent_chime", { ...base, ...native, played: true });
    else {
      if (event.state === "failed") console.error(JSON.stringify({ event: "voice_sent_chime", ...base, ...native, played: false, skipped: "native_failed", error: event.error ?? null }));
      voiceLog("voice_sent_chime", { ...base, ...native, played: false, skipped: event.state === "failed" ? "native_failed" : event.reason ?? "native_skipped", error: event.error ?? null });
    }
  }

  /** Resolves when the cue has finished, at most `ACK_CUE_MS` from now; `cancelCue` ends the wait early. */
  private waitForCue(): Promise<void> {
    const ms = Math.min(ACK_CUE_MS, this.cueEndsAt - Date.now());
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.cueWait = null; resolve(); }, ms);
      this.cueWait = { timer, resolve };
    });
  }

  /** Barge-in / Stop / hang-up: drop the pending wait for the cue tail and mark the reply being fed so it never starts speaking. */
  private cancelCue() {
    if (this.cueWait) { clearTimeout(this.cueWait.timer); this.cueWait.resolve(); this.cueWait = null; }
    this.cueEndsAt = 0;
    if (this.reply) this.reply.cancelled = true;
    this.settleGates(false);
    this.live.clear();
  }

  /** Every playback hold still waiting is dropped (go = false) and its bound cleared: barge-in, stop, mute / Just listen, hang-up, a finished playback phase. */
  private settleGates(go: boolean) {
    for (const reply of this.replies.values()) { this.clearHold(reply); if (!go) reply.cancelled = true; reply.gate?.settle(go); }
  }
  private clearHold(reply: LocalReply) { if (reply.holdTimer) { clearTimeout(reply.holdTimer); reply.holdTimer = undefined; } }
  /** The reply must have started within the bound of the step it is in; `voice_reply_hold_timeout` otherwise. */
  private armHoldTimer(reply: LocalReply) {
    this.clearHold(reply);
    if (reply.failed || reply.cancelled || reply.startedAt || !this.replies.has(reply.utterance)) return;
    const deadline = reply.forcedReleaseAt ? reply.forcedReleaseAt + REPLY_AFTER_RELEASE_MS
      : reply.audioReadyAt ? reply.audioReadyAt + REPLY_AFTER_READY_MS
      : reply.requestedAt ? reply.requestedAt + REPLY_SYNTH_MAX_MS
      : reply.firstTextAt + REPLY_NO_REQUEST_MS;
    reply.holdTimer = setTimeout(() => this.holdTimeout(reply), Math.max(0, deadline - Date.now()));
  }
  private holdTimeout(reply: LocalReply) {
    reply.holdTimer = undefined;
    if (reply.failed || reply.cancelled || reply.startedAt || !this.replies.has(reply.utterance)) return;
    const now = Date.now();
    const release = !!reply.gate?.pending && !!reply.micPaused && !reply.forcedReleaseAt;
    const state = {
      utterance: reply.utterance, action: release ? "release_playback" : "abandon_reply", pendingStep: reply.gate?.pending ? (reply.step ?? "unknown") : "none",
      gatePending: !!reply.gate?.pending, micPaused: !!reply.micPaused, synthRequested: !!reply.requestedAt, audioReady: !!reply.audioReadyAt, forcedRelease: !!reply.forcedReleaseAt,
      ageMs: now - reply.firstTextAt, sinceRequestMs: reply.requestedAt ? now - reply.requestedAt : null, sinceReadyMs: reply.audioReadyAt ? now - reply.audioReadyAt : null,
      live: [...this.live.keys()], replyOpen: this.reply === reply, replyOps: this.replyOps, ...this.micState(),
    };
    console.error(JSON.stringify({ event: "voice_reply_hold_timeout", ...state }));
    voiceLog("voice_reply_hold_timeout", state);
    if (release) { reply.forcedReleaseAt = now; reply.gate!.settle(true); this.armHoldTimer(reply); return; }
    this.abortReply(reply, new Error(`the voice reply did not start (${state.pendingStep === "none" ? (reply.requestedAt ? "audio never came back" : "nothing was requested") : `waiting on ${state.pendingStep}`})`));
  }
  /** Bounds a step the reply waits on: rejects when `work` has not settled in `ms`. */
  private bounded<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${what} (no answer after ${ms} ms)`)), ms);
      work.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
    });
  }

  /** The device's focus right now; a throwing getter is loud and counts as "not reported". */
  private readFocus(where: string): CallFocus | null {
    const getter = this.getThread().getFocus;
    if (!getter) return null;
    try { return getter.call(this.getThread()) ?? null; }
    catch (error) { console.error(JSON.stringify({ event: "call_focus_error", where, message: message(error) })); return null; }
  }
  /**
   * Locks the focus for the utterance that is starting. Only the FIRST speech start counts: later segments joined into the same message
   * (pending parts, or an earlier segment still being transcribed) keep it. Just listen never locks (its buffer is sent much later).
   */
  private lockFocus(why: string, confirmedAtMs?: number) {
    if (this.listenOnly || this.pendingParts.length || (this.focusStart && this.transcribeInFlight > 0)) return;
    if (this.focusStart && this.s.windowSharing?.enabled && this.bargeIn) return;
    this.callWindow.discard();
    const focus = this.readFocus(why);
    this.focusStart = focus ? { ...focus, capturedAtMs: confirmedAtMs ?? Date.now() } : null;
    if (why !== "first_segment" && this.getThread().macCommander && this.focusStart?.capturedAtMs) {
      this.callWindow.start(this.focusStart.capturedAtMs);
    }
    if (focus) { voiceLog("call_focus_locked", { why, state: focus.state, thread: focus.threadId, reason: focus.reason }); this.set({}); }
  }
  private clearFocus() { if (this.focusStart) { this.callWindow.discard(); this.focusStart = null; this.set({}); } }

  private onSpeechStart() {
    if (this.io.duplex) {
      this.clearTimer();
      // Smart-turn calls bound the hold: keep a (polling) timer running so endless "speech" cannot strand the pending message.
      if (this.pendingParts.length && this.modelTurnComplete() !== null && !this.listenOnly) this.armTurnTimer();
    }
    voiceLog("voice_input_started", { engine: this.s.engine, speaking: this.s.speaking, queuedUtterances: this.live.size });
    // The native queue-mode call interrupts playback by tap. A mic onset during drafting
    // can be room noise. Wait for transcription, then let a real new send supersede the reply.
    if (this.holdsReplyDuringSpeech) return;
    if (this.io.duplex && !this.listenOnly) this.provisionalOnset();
    else {
      if (this.awaiting) voiceLog("voice_reply_superseded", { speaking: this.s.speaking });
      // Half-duplex: a speech onset supersedes the spoken answer, even before its first chunk.
      this.awaiting = null;
      if (this.turnWatch) this.turnWatch.superseded = true;
      // A new sound must not strand an already-completed utterance indefinitely.
      if (this.s.speaking) this.stopSpeaking();
    }
    if (this.s.mode === "interrupt" && !this.listenOnly && this.getThread().isBusy()) {
      void this.getThread().stopTurn().catch(error => this.fail("Could not stop the agent", error));
    }
  }

  /**
   * Duplex call: a mic onset is PROVISIONAL until its segment resolves, because many onsets are room noise (the segment is then rejected: `notice skipped`,
   * `segment-dropped`, an empty transcript, or the engine just goes back to listening). Playback is still stopped at once (barge-in stays fast), but what was
   * playing and the awaited reply are remembered: real user text supersedes them (`resolveOnset(true)`), noise brings them back (`resolveOnset(false)`).
   */
  private provisionalOnset() {
    let o = this.onset;
    if (!o) o = this.onset = { at: Date.now(), count: 0, awaited: null, watch: null, watchWasSuperseded: false, interrupted: null, stopped: false, settle: null, cap: null };
    o.count++;
    if (o.settle) { clearTimeout(o.settle); o.settle = null; }
    this.armOnsetCap(o);
    if (this.awaiting) {
      o.awaited ??= this.awaiting;
      voiceLog("voice_reply_suspended", { speaking: this.s.speaking, baseline: this.awaiting.baseline, onsets: o.count });
      this.awaiting = null;
    }
    if (this.turnWatch) {
      if (o.watch !== this.turnWatch) { o.watch = this.turnWatch; o.watchWasSuperseded = this.turnWatch.superseded; }
      this.turnWatch.superseded = true;
    }
    if (this.s.speaking && !o.stopped) {
      o.stopped = true;
      if (this.local) {
        const items: InterruptedItem[] = [];
        for (const id of this.live.keys()) {
          const reply = this.startedReplies.get(id);
          if (!reply || reply.failed || reply.cancelled || !reply.target) continue;
          const chunks = reply.chunks ?? [];
          const from = Math.min(reply.played ?? 0, chunks.length);
          const open = this.reply === reply;
          if (from >= chunks.length && !open) continue;
          items.push({ reply, from, open });
        }
        if (items.length) o.interrupted = { at: Date.now(), items };
      }
      this.onsetStopping = true;
      try { this.stopSpeaking(); } finally { this.onsetStopping = false; }
    }
  }

  private armOnsetCap(o: Onset) {
    if (o.cap) clearTimeout(o.cap);
    o.cap = setTimeout(() => {
      o.cap = null;
      if (this.onset !== o) return;
      // Still hearing the user (or transcribing): keep waiting; otherwise the engine lost the verdict, which must not strand the reply.
      if (this.speechOpen || this.transcribeInFlight > 0 || this.s.engine === "speech" || this.s.engine === "transcribing") { this.armOnsetCap(o); return; }
      console.error(JSON.stringify({ event: "voice_onset_unresolved", onsets: o.count, sinceOnsetMs: Date.now() - o.at, engine: this.s.engine }));
      voiceLog("voice_onset_unresolved", { onsets: o.count, sinceOnsetMs: Date.now() - o.at, engine: this.s.engine });
      this.resolveOnset(false, "cap");
    }, ONSET_MAX_MS);
  }

  /** A rejection signal (or a quiet engine) was seen: when nothing else is open after a short settle, the onset was noise. */
  private scheduleOnsetSettle() {
    const o = this.onset;
    if (!o) return;
    if (o.settle) clearTimeout(o.settle);
    o.settle = setTimeout(() => {
      o.settle = null;
      if (this.onset !== o) return;
      if (this.speechOpen || this.transcribeInFlight > 0 || this.s.engine === "speech" || this.s.engine === "transcribing") return; // a later event reschedules
      this.resolveOnset(false, "settled");
    }, ONSET_SETTLE_MS);
  }

  /** Forget the provisional state without restoring or superseding anything (call end, Just listen). */
  private dropOnset() {
    const o = this.onset;
    if (!o) return;
    if (o.settle) clearTimeout(o.settle);
    if (o.cap) clearTimeout(o.cap);
    this.onset = null;
  }

  /** The user (or a hard stop) decided the old reply is over: an unresolved onset keeps its marker but has nothing left to restore. */
  private forgetSuspended(why: string) {
    const o = this.onset;
    if (!o || (!o.awaited && !o.interrupted)) return;
    voiceLog("voice_onset_suspension_dropped", { why, awaited: !!o.awaited, interrupted: !!o.interrupted });
    o.awaited = null; o.interrupted = null;
  }

  private resolveOnset(real: boolean, why: string) {
    const o = this.onset;
    if (!o) return;
    this.dropOnset();
    if (real) {
      if (o.awaited || o.interrupted) voiceLog("voice_reply_superseded", { speaking: !!o.interrupted || o.stopped, via: why, onsets: o.count });
      return;
    }
    if (o.watch && !o.watchWasSuperseded && this.turnWatch === o.watch) o.watch.superseded = false;
    if (!o.awaited && !o.interrupted) return;
    const generation = this.generation;
    const interrupted = o.interrupted;
    const lineageOf = (r: LocalReply) => r.lineage ?? r.utterance;
    const first = interrupted?.items[0];
    const previous = first ? this.resumeCounts.get(lineageOf(first.reply)) ?? 0 : 0;
    const view = this.view;
    const tagged = this.lastTaggedUser(view.messages);
    const fields = {
      why, onsets: o.count, sinceOnsetMs: Date.now() - o.at, restoredAwaited: !!o.awaited, awaitedBaseline: o.awaited?.baseline ?? null,
      replyTextAlreadyArrived: tagged >= 0 && view.messages.slice(tagged + 1).some(m => m.role === "assistant" && m.text.trim()),
      interruptedUtterances: interrupted?.items.map(i => i.reply.utterance) ?? [],
    };
    let restoreAwaited = !!o.awaited;
    if (interrupted && first && previous >= MAX_FALSE_RESUMES) {
      const gaveUp = { utterance: first.reply.utterance, chunk: first.from, resumes: previous, sinceStopMs: Date.now() - interrupted.at };
      console.error(JSON.stringify({ event: "voice_false_interruption_gave_up", ...gaveUp }));
      voiceLog("voice_false_interruption_gave_up", gaveUp);
      this.showNotice(FALSE_INTERRUPTION_NOTICE);
      restoreAwaited = false; // the reply stays stopped; its later blocks are dropped, loudly
    } else if (interrupted && first) {
      const count = previous + 1;
      this.resumeCounts.set(lineageOf(first.reply), count);
      // The old utterance may still be settling its stop; only then re-speak.
      void this.lastStop.then(() => {
        if (!this.s.active || generation !== this.generation || this.onset?.interrupted) return;
        this.resumeInterrupted(interrupted, count);
        if (o.awaited && !this.awaiting) { this.awaiting = o.awaited; this.observeThread(this.view); }
        else this.observeThread(this.view);
      });
      voiceLog("voice_false_onset_recovered", fields);
      return;
    }
    if (restoreAwaited && o.awaited && !this.awaiting) this.awaiting = o.awaited;
    voiceLog("voice_false_onset_recovered", fields);
    if (restoreAwaited) this.observeThread(this.view);
  }

  /** Re-speaks the interrupted sentence (from its start), the sentences after it, and keeps an open reply open for the text still to come. */
  private resumeInterrupted(interrupted: { at: number; items: InterruptedItem[] }, resumes: number) {
    for (const item of interrupted.items) {
      const old = item.reply;
      const chunks = (old.chunks ?? []).slice(item.from);
      const lineage = old.lineage ?? old.utterance;
      const reply: LocalReply = { utterance: `call-${this.generation}-${++this.replyCount}`, target: old.target, stream: item.open ? old.stream : createSpokenStream(), seq: 0, started: false, failed: false, tail: Promise.resolve(), firstTextAt: Date.now(), lineage };
      voiceLog("voice_false_interruption_resumed", { utterance: old.utterance, resumedAs: reply.utterance, chunk: item.from, remaining: chunks.length, open: item.open, sinceStopMs: Date.now() - interrupted.at, resumes });
      for (const chunk of chunks) this.sendSentence(reply, chunk);
      if (item.open) this.reply = reply;
      else if (reply.started) this.finishReply(reply);
    }
  }

  private showNotice(notice: string) {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.set({ notice });
    this.noticeTimer = setTimeout(() => { this.noticeTimer = null; this.set({ notice: null }); }, NOTICE_MS);
  }

  /** Spoken Just listen commands. Returns true when the segment was consumed (a command, a duplicate of one, or a wake word held for the next segment). */
  private voiceSegment(text: string, turnComplete?: number | null): boolean {
    const route = this.voiceGate.route(text, this.listenOnly, Date.now(), turnComplete, () => this.releaseHeldVoice());
    if (route.kind === "hold") { voiceLog("voice_listen_command_held", { chars: text.length }); return true; }
    if (route.kind === "pass") { for (const part of route.segments) this.onSegment(part, turnComplete, true); return true; }
    if (route.kind === "drop") { voiceLog("voice_listen_command", { command: route.command, action: "duplicate_dropped", source: "voice", beforeChars: 0, afterChars: 0, buffered: this.listenBuffer.length, ignored: "duplicate" }); return true; }
    this.runVoiceCommand(route);
    return true;
  }
  private releaseHeldVoice() {
    const held = this.voiceGate.takeHeld();
    if (held && this.s.active) this.onSegment(held.text, held.turnComplete, true);
  }
  private runVoiceCommand(r: Extract<VoiceRoute, { kind: "command" }>) {
    const wasListening = this.listenOnly;
    let action: string;
    if (r.command === "listen") {
      if (wasListening) { action = "already_listening"; if (r.before) this.listenBuffer.push(r.before); }
      else { action = "enter"; if (r.before) this.pendingParts.push(r.before); this.setListenOnly(true, "voice"); }
      if (r.after) this.listenBuffer.push(r.after);
    } else {
      action = "resume";
      if (r.before) this.listenBuffer.push(r.before);
      if (r.after) this.listenBuffer.push(r.after);
    }
    this.syncListenSession();
    voiceLog("voice_listen_command", { command: r.command, action, source: "voice", beforeChars: r.before.length, afterChars: r.after.length, buffered: this.listenBuffer.length, merged: r.merged, ...(wasListening && r.command === "listen" ? { ignored: "already_listening" } : {}) });
    if (r.command === "resume") this.setListenOnly(false, "voice");
    this.set({});
  }

  private onSegment(raw: string, turnComplete?: number | null, voiceChecked = false) {
    const text = raw.trim();
    if (!text || (!voiceChecked && this.s.active && this.voiceSegment(text, turnComplete))) {
      if (!this.pendingParts.length && this.transcribeInFlight === 0) this.clearFocus();
      return;
    }
    if (this.listenOnly) {
      this.listenBuffer.push(text);
      this.syncListenSession();
      voiceLog("voice_listen_segment", { text, chars: text.length, segments: this.listenBuffer.length });
      this.set({});
      return;
    }
    if (this.getInterceptor()?.(text) === "consume") {
      if (!this.pendingParts.length) this.clearFocus();
      return;
    }
    // Some paths deliver a segment without a speech-start: lock at the first segment instead.
    if (!this.focusStart && !this.pendingParts.length) this.lockFocus("first_segment");
    this.pendingParts.push(text);
    this.pendingTurnComplete = turnComplete;
    this.holdReleased = false;
    const arrived = Date.now();
    const voiceEndAt = this.arrivedSegment.voiceEndAt ?? arrived;
    this.pendingVoiceEndAt = this.pendingParts.length === 1 || this.pendingVoiceEndAt === null ? voiceEndAt : Math.max(this.pendingVoiceEndAt, voiceEndAt);
    this.lastTranscriptAt = arrived;
    voiceLog("voice_segment", { text, chars: text.length, speaking: this.s.speaking, sinceTtsEndMs: this.lastTtsEndAt ? Date.now() - this.lastTtsEndAt : null, sinceCueMs: this.lastCueAt ? Date.now() - this.lastCueAt : null });
    this.set({});
    this.armTurnTimer();
  }

  /** True while the timer must not send: the user is speaking again or (duplex) a segment is still being transcribed. Half-duplex keeps its old rule (engine in "speech"). */
  private sendBlocked() {
    if (!this.io.duplex) return this.s.engine === "speech";
    return this.speechOpen || this.transcribeInFlight > 0 || this.s.engine === "speech" || this.s.engine === "transcribing";
  }

  /**
   * Duplex calls send at (end of voiced audio + target), never sooner than 300 ms after the transcript arrived, and never while the user is speaking or a segment is in flight
   * (re-checked every 250 ms; a resumed utterance re-arms from its own end of voice). Half-duplex calls keep the old flat delay from the transcript.
   */
  private armTurnTimer() {
    this.clearTimer();
    const text = this.pendingParts.at(-1) ?? "";
    if (!this.io.duplex) {
      voiceLog("voice_turn_timer", { segments: this.pendingParts.length, delayMs: this.delayMs, unfinished: false });
      this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.delayMs);
      return;
    }
    const now = Date.now();
    const model = this.modelTurnComplete();
    const voiceEndAt = this.pendingVoiceEndAt ?? now;
    let complete: boolean, rule: string, targetMs: number, minAfterTranscriptMs: number;
    if (model !== null) {
      const classified = classifyPending(text);
      rule = classified.rule;
      const vetoed = rule.startsWith("continuation_mark") || rule.startsWith("filler_word");
      complete = model >= 0.5 && !vetoed;
      if (!complete && !vetoed && model < 0.5) {
        // "Stop." / "Yes.": one to three words ending in terminal punctuation are complete turns whatever the model says.
        const whole = this.pendingParts.join(" ");
        if ((whole.match(/\S+/g)?.length ?? 0) <= 3 && classifyPending(whole).rule === "terminal_punctuation") { complete = true; rule = "short_command"; }
      }
      targetMs = complete ? SEND_AFTER_COMPLETE_MS : SEND_AFTER_INCOMPLETE_MS;
      minAfterTranscriptMs = complete ? SEND_MIN_AFTER_TRANSCRIPT_COMPLETE_MS : SEND_MIN_AFTER_TRANSCRIPT_MS;
    } else {
      this.reportTurnModelMissing();
      ({ complete, rule } = classifyPending(text));
      targetMs = complete ? SEND_AFTER_SPEECH_MS : SEND_AFTER_UNFINISHED_MS;
      minAfterTranscriptMs = SEND_MIN_AFTER_TRANSCRIPT_MS;
    }
    const fireAt = Math.max(voiceEndAt + targetMs, this.lastTranscriptAt + minAfterTranscriptMs);
    if (this.sendBlocked() && !(model !== null && this.holdReleased)) {
      if (model !== null) {
        const holdUntil = Math.max(fireAt, this.lastTranscriptAt) + (complete ? COMPLETE_HOLD_MS : UNFINISHED_HOLD_MS);
        if (now >= holdUntil) {
          voiceLog("voice_turn_hold_capped", { segments: this.pendingParts.length, speechOpen: this.speechOpen, transcribeInFlight: this.transcribeInFlight, engine: this.s.engine, heldMs: now - fireAt, turnComplete: model, reason: complete ? "complete" : "unfinished" });
          void this.flush("hold_capped");
          return;
        }
        this.timer = setTimeout(() => { this.timer = null; if (this.pendingParts.length) this.armTurnTimer(); }, Math.min(SEND_DEFER_POLL_MS, holdUntil - now));
      } else this.timer = setTimeout(() => { this.timer = null; if (this.pendingParts.length) this.armTurnTimer(); }, SEND_DEFER_POLL_MS);
      if (!this.deferLogged) {
        this.deferLogged = true;
        voiceLog("voice_turn_timer", { deferred: true, segments: this.pendingParts.length, speechOpen: this.speechOpen, transcribeInFlight: this.transcribeInFlight, engine: this.s.engine, turnComplete: this.pendingTurnComplete ?? null });
      }
      return;
    }
    this.deferLogged = false;
    const delayMs = Math.max(0, fireAt - now);
    voiceLog("voice_turn_timer", { segments: this.pendingParts.length, targetMs, reason: complete ? "complete" : "unfinished", decision: model !== null ? "model" : "legacy", turnComplete: this.pendingTurnComplete ?? null, rule, sinceEndOfVoiceMs: now - voiceEndAt, transcriptionLatencyMs: this.arrivedSegment.latencyMs, delayMs });
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delayMs);
  }

  /** A segment was dropped while a smart-turn is pending: speech that opened since is most likely noise, so stop holding the send for it. */
  private releaseHold(why: string) {
    if (!this.io.duplex || !this.pendingParts.length || this.modelTurnComplete() === null || this.holdReleased || this.listenOnly) return;
    this.holdReleased = true;
    voiceLog("voice_turn_hold_released", { why, segments: this.pendingParts.length, speechOpen: this.speechOpen, transcribeInFlight: this.transcribeInFlight, engine: this.s.engine });
    this.armTurnTimer();
  }

  /** The last pending segment's model verdict when there is one (finite number), else null (legacy punctuation timing). */
  private modelTurnComplete(): number | null {
    const v = this.pendingTurnComplete;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  }

  /** Loud fallback: once per call log why the model verdict is missing; show the user a notice when the model errored. */
  private reportTurnModelMissing() {
    if (this.turnModelMissingReported) return;
    this.turnModelMissingReported = true;
    const error = this.pendingTurnComplete === null || typeof this.pendingTurnComplete === "number";
    voiceLog("voice_turn_model_missing", { reason: error ? "error" : "absent" });
    if (error) this.showNotice(TURN_MODEL_UNAVAILABLE_NOTICE);
  }

  private clearTimer() { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }

  /** Id of the newest user message (tagged or not): a call that does not speak replies sends untagged text. */
  private lastUserId(messages = this.view.messages) {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") return messages[i].id;
    return null;
  }

  private lastTaggedUser(messages = this.view.messages) {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user" && messages[i].text.includes(TAG)) return i;
    return -1;
  }

  private async flush(reason = "autosend_timer", submissionId?: string, attachmentsWaited = false): Promise<void> {
    if (!this.pendingParts.length) return;
    // The timer may not send while the user is speaking again or a segment is in flight; the explicit sends (Just listen Send, hangup, retry) do not wait.
    if (reason === "autosend_timer" && this.sendBlocked() && !this.holdReleased) {
      if (this.io.duplex && !this.timer) this.armTurnTimer();
      return;
    }
    // Backstop for every path nobody thought of: while Just listen is on (or a session is preserved) only the explicit Send may submit.
    if (reason !== "listen_only_send" && (this.listenOnly || this.liveListenSession())) {
      const held = this.pendingParts.splice(0);
      const kept = this.liveListenSession();
      if (this.listenOnly) { this.listenBuffer.push(...held); this.syncListenSession(); }
      else if (kept) kept.buffer.push(...held);
      const fields = { reason, parts: held.length, chars: held.join(" ").length, modeOn: this.listenOnly };
      console.error(JSON.stringify({ event: "voice_listen_guard_blocked", ...fields }));
      voiceLog("voice_listen_guard_blocked", fields);
      this.set({});
      return;
    }
    // A pending attachment is still uploading: hold this turn (the caption says "Attaching…") until it is ready, at most ATTACH_WAIT_MS. Hangup never waits.
    if (!attachmentsWaited && reason !== "hangup" && this.unfinishedUploads().some(a => !a.slowReported)) {
      if (this.attachHold) return; // the waiting flush sends everything pending, including what was added meanwhile
      this.attachHold = true;
      const heldAt = Date.now(), held = this.generation;
      this.set({});
      await this.waitForUploads(ATTACH_WAIT_MS);
      this.attachHold = false;
      if (held !== this.generation || !this.pendingParts.length) { this.set({}); return; }
      const slow = this.unfinishedUploads();
      if (slow.length) {
        for (const entry of slow) entry.slowReported = true;
        const names = slow.map(a => a.name).join(", ");
        voiceLog("call.attachment_upload_slow", { files: slow.map(a => ({ name: a.name, bytes: a.bytes, progress: a.progress ?? 0 })), waitedMs: Date.now() - heldAt, reason, action: "sent_without_it_kept_pending" });
        this.attachmentError = `${names} ${slow.length === 1 ? "is" : "are"} still uploading. Your message was sent without ${slow.length === 1 ? "it" : "them"}; ${slow.length === 1 ? "it stays" : "they stay"} attached for your next message.`;
        this.showNotice(`Sent without ${names} (still uploading)`);
      }
      this.set({});
      return this.flush(reason, submissionId, true);
    }
    // Speech that failed to send goes out FIRST, in its original order, with this delivery (the guard above already kept Just listen out of here).
    // It leaves failedParts only now, so a Retry tap during the in-flight send finds nothing to resend; a failed send puts it all back below, in order.
    const resentFailedParts = reason === "retry_unsent" ? this.retryParts : this.failedParts.length;
    if (reason !== "retry_unsent" && this.failedParts.length) {
      this.pendingParts.unshift(...this.failedParts);
      this.failedParts = [];
      voiceLog("voice_failed_parts_resent", { reason, resentFailedParts, newParts: this.pendingParts.length - resentFailedParts });
    }
    this.retryParts = 0;
    const segments = this.pendingParts.length;
    const text = this.pendingParts.join(" ");
    const quiet = reason === "standby_command" || this.pendingParts.some(p => this.standbyParts.has(p));
    const now = Date.now();
    const sinceEndOfVoiceMs = this.pendingVoiceEndAt !== null ? now - this.pendingVoiceEndAt : null;
    this.pendingVoiceEndAt = null; this.pendingTurnComplete = undefined; this.holdReleased = false; this.deferLogged = false;
    const sendFields = { submissionId: submissionId ?? null, text: quiet ? undefined : text, chars: text.length, segments, parts: segments, sinceEndOfVoiceMs, reason, speaking: this.s.speaking, sinceTtsEndMs: this.lastTtsEndAt ? now - this.lastTtsEndAt : null, sinceCueMs: this.lastCueAt ? now - this.lastCueAt : null, delayMs: this.delayMs, resentFailedParts };
    if (!hasSpeech(text)) { voiceLog("voice_send", { ...sendFields, delivery: null }); this.pendingParts = []; this.callWindow.discard(); this.focusStart = null; this.set({}); return; }
    const speak = this.s.speak && (!this.local || this.localReady);
    this.closeReply();
    const baseline = this.view.messages[this.lastTaggedUser()]?.id ?? null;
    this.pendingParts = [];
    // The focus locked when this utterance began, plus where the device is now (reported as `changed_to` when it moved). Read once; the lock is spent.
    const startFocus = resentFailedParts > 0 && this.failedFocus ? this.failedFocus : this.focusStart;
    const windowToken = this.callWindow.take(resentFailedParts ? undefined : startFocus?.capturedAtMs);
    this.focusStart = null; this.failedFocus = null;
    const endFocus = this.readFocus("flush");
    const focusWire = (startFocus ?? endFocus) ? snapshotForUtterance((startFocus ?? endFocus)!, startFocus ? endFocus : null) : undefined;
    this.spokenDone.clear();
    this.awaiting = speak ? { baseline } : null;
    // The user's own words went out: whatever an unresolved onset suspended belongs to the old turn.
    this.forgetSuspended("send");
    const watch = { baseline: this.lastUserId(), superseded: false, responding: false };
    this.turnWatch = watch;
    const generation = this.generation;
    if (!this.failedParts.length) this.actionError = null;
    this.set({});
    this.turnSentAt = Date.now();
    const chimeTurn = this.io.playSentChime ? { id: submissionId ?? `turn-${this.turnSentAt}`, sentAt: this.turnSentAt, endOfVoiceAt: sinceEndOfVoiceMs !== null ? this.turnSentAt - sinceEndOfVoiceMs : null } : null;
    this.chimeTurn = chimeTurn;
    // Every file that finished uploading goes with this turn, exactly as a typed message with attachments would carry it.
    const carried = this.attachments.filter(a => a.state === "ready" && a.uploaded);
    for (const a of carried) this.sendingNow.add(a);
    try {
      const outgoing = speak ? text + (reason === "listen_only_send" ? LONG_DICTATION_SUFFIX : VOICE_CALL_SUFFIX) : text;
      const files = carried.length ? carried.map(a => a.uploaded!) : undefined;
      const submittedAt = this.turnSentAt;
      voiceLog("voice_timing", { phase: "submit", submittedAt });
      const dispatch = this.sendTail.then(() => {
        voiceLog("voice_timing", { phase: "dispatch", submittedAt, at: Date.now() });
        if (focusWire && windowToken && generation === this.generation && this.s.windowSharing?.enabled && this.getThread().macCommander)
          focusWire.window_token = windowToken;
        return focusWire ? this.getThread().sendText(outgoing, files, { focus: focusWire }) : files ? this.getThread().sendText(outgoing, files) : this.getThread().sendText(outgoing);
      });
      this.sendTail = dispatch.catch(() => {});
      const delivery = await dispatch;
      voiceLog("voice_send", { ...sendFields, delivery: delivery ?? null, attachments: carried.length });
      for (const a of carried) this.sendingNow.delete(a);
      if (carried.length) {
        this.attachments = this.attachments.filter(a => !carried.includes(a));
        if (!this.attachments.some(a => a.state === "failed")) this.attachmentError = null;
        voiceLog("call.attachment_sent", { files: carried.map(a => ({ name: a.name, id: a.uploaded!.id, bytes: a.bytes })) });
        this.discardFiles(carried);
      }
      console.debug("voice_call.autosend_dispatched", { segments });
      this.saveFailed();
      this.set({});
    } catch (error) {
      for (const a of carried) this.sendingNow.delete(a);
      voiceLog("voice_send", { ...sendFields, delivery: "failed", error: message(error), attachments: carried.length });
      if (carried.length) voiceLog("call.attachment_send_failed", { kept_pending: carried.map(a => a.name), error: message(error) });
      this.failedParts.push(text);
      if (!this.failedFocus && startFocus) this.failedFocus = startFocus;
      this.saveFailed();
      if (this.chimeTurn === chimeTurn) this.chimeTurn = null;
      if (this.turnWatch === watch) { this.awaiting = null; this.turnWatch = null; }
      if (generation !== this.generation) { this.set({}); return; }
      this.fail("Could not send speech", error);
    }
  }

  private saveFailed() {
    if (!this.recoveryKey) return;
    try {
      const key = `freddai.voiceCall.unsent.${this.recoveryKey}`;
      if (this.failedParts.length) localStorage.setItem(key, JSON.stringify(this.failedParts));
      else localStorage.removeItem(key);
    } catch (error) { console.warn("voice_call.recovery_write_failed", error); }
  }

  /** Feed the thread's latest state; speaks the reply once the agent is idle and answered the last spoken-reply message. */
  observeThread(view: ThreadView) {
    this.view = view;
    this.observeTurn(view);
    if (this.s.engine === "speech" || this.pendingParts.length) { this.observeSkip("observeThread", this.s.engine === "speech" ? "engine_speech" : "pending_parts", view); return; }
    if (this.holdsReplyDuringSpeech && (this.speechOpen || this.transcribeInFlight > 0)) { this.observeSkip("observeThread", this.speechOpen ? "speech_open" : "transcribe_in_flight", view); return; }
    if (this.local) { this.feedLocal(view); return; }
    if (!this.s.active || !this.awaiting || view.busy || this.s.speaking || this.timer || this.pendingParts.length) {
      this.observeSkip("observeThread", !this.s.active ? "call_inactive" : !this.awaiting ? "not_awaiting_reply" : view.busy ? "agent_busy" : this.s.speaking ? "already_speaking" : "turn_timer_pending", view);
      return;
    }
    const index = this.lastTaggedUser(view.messages);
    if (index < 0 || view.messages[index].id === this.awaiting.baseline) { this.observeSkip("observeThread", index < 0 ? "no_call_user_message" : "user_message_not_yet_in_transcript", view); return; }
    const replies = view.messages.slice(index + 1).filter(m => m.role === "assistant" && m.text.trim());
    if (!replies.length) { this.observeSkip("observeThread", "no_assistant_text_yet", view); return; }
    this.lastObserveSkip = "";
    this.awaiting = null;
    const spokenReply = replies.find(m => hasSpokenBlock(m.text)) ?? replies[0];
    const text = extractSpoken(spokenReply.text);
    if (text) {
      this.set({ spokenMessageId: spokenReply.id });
      void this.speakAloud(text);
    }
  }

  /** Why `observeThread`/`feedLocal` returned without acting. Logged only when the reason changes, so the poll loop cannot flood the log. */
  private lastObserveSkip = "";
  private observeSkip(where: "observeThread" | "feedLocal", reason: string, view: ThreadView) {
    if (reason === "not_awaiting_reply" && this.onset?.awaited) reason = "onset_unresolved";
    const key = `${where}:${reason}`;
    if (key === this.lastObserveSkip) return;
    this.lastObserveSkip = key;
    voiceLog("voice_observe_skip", { where, reason, engine: this.s.engine, active: this.s.active, awaitingBaseline: this.awaiting?.baseline ?? null, busy: view.busy, speaking: this.s.speaking, timer: !!this.timer, pendingParts: this.pendingParts.length, speechOpen: this.speechOpen, transcribeInFlight: this.transcribeInFlight, local: !!this.local, localReady: this.localReady, messages: view.messages.length });
  }

  /**
   * Follow the host transcript once it contains the submitted user message. A busy turn can start
   * streaming text before playback starts. A settled turn clears the indicator even without a reply.
   */
  private observeTurn(view: ThreadView) {
    const watch = this.turnWatch;
    if (!this.s.active || !watch) return;
    const userId = this.lastUserId(view.messages);
    if (userId === null || userId === watch.baseline) return;
    if (!watch.superseded && !watch.firstText) {
      const user = view.messages.findIndex(m => m.id === userId && m.role === "user");
      const answer = view.messages.slice(user + 1).find(m => m.role === "assistant" && m.text.trim());
      if (answer) {
        const text = answer.text.trimStart();
        if (!"<spoken>".startsWith(text) && text.replace(/^<spoken>/, "").trim()) {
          watch.firstText = true;
          // Both React shells deliver the view from an effect after commit.
          voiceLog("voice_timing", { phase: "view_first_text", submittedAt: this.turnSentAt, at: Date.now() });
        }
      }
    }
    if (view.busy) {
      const user = view.messages.findIndex(m => m.id === userId && m.role === "user");
      if (!watch.responding && view.messages.slice(user + 1).some(m => m.role === "assistant" && m.text.trim())) {
        watch.responding = true;
        this.set({});
      }
      return;
    }
    this.turnWatch = null;
    if (!view.failed) { this.set({}); return; }
    this.awaiting = null;
    const line = failureLine(view.failed);
    console.error(JSON.stringify({ event: "voice_call.turn_failed", error: view.failed, line }));
    voiceLog("voice_turn_failed", { error: view.failed, line });
    this.actionError = line;
    this.set({});
    if (!watch.superseded && this.s.engine !== "speech" && !this.pendingParts.length && this.s.speak && (!this.local || this.localReady)) void this.speak(line);
  }

  /** Streams the assistant's `<spoken>` block to the local engine sentence by sentence while the turn is busy, then finishes the utterance. A finished turn with no block speaks its first two sentences. */
  private feedLocal(view: ThreadView) {
    if (!this.s.active || !this.awaiting || !this.localReady) { this.observeSkip("feedLocal", !this.s.active ? "call_inactive" : !this.awaiting ? "not_awaiting_reply" : "local_engine_not_ready", view); return; }
    const index = this.lastTaggedUser(view.messages);
    if (index < 0 || view.messages[index].id === this.awaiting.baseline) { this.observeSkip("feedLocal", index < 0 ? "no_call_user_message" : "user_message_not_yet_in_transcript", view); return; }
    const replies = view.messages.slice(index + 1).filter(m => m.role === "assistant" && m.text.trim());
    const offsetOf = (m: { id: string }) => this.spokenDone.get(m.id) ?? 0;
    const target = replies.find(m => hasSpokenBlock(m.text.slice(offsetOf(m)))) ?? (this.spokenDone.size ? undefined : replies[replies.length - 1]);
    const done = !view.busy && !this.timer && !this.pendingParts.length;
    if (!target) {
      // Every spoken block of this turn was already handed to the voice; the turn is only still writing/working.
      if (this.spokenDone.size && done) this.awaiting = null;
      this.observeSkip("feedLocal", this.spokenDone.size ? "spoken_done_turn_still_busy" : "no_assistant_text_yet", view);
      return;
    }
    this.lastObserveSkip = "";
    const offset = offsetOf(target);
    if (!this.reply || this.reply.target !== target.id) {
      if (this.reply?.started) this.closeReply();
      this.reply = { utterance: `call-${this.generation}-${++this.replyCount}`, target: target.id, stream: createSpokenStream(), seq: 0, started: false, failed: false, tail: Promise.resolve(), firstTextAt: Date.now() };
    }
    const reply = this.reply;
    for (const chunk of reply.stream.push(offset ? target.text.slice(offset) : target.text, done)) this.sendSentence(reply, chunk);
    if (done && !reply.started && !this.spokenDone.size && !hasSpokenBlock(target.text)) {
      // The model forgot the tag: read the start of the answer instead of staying silent. Only once the turn is over, when no tag can still arrive.
      const chunks = untaggedSpeech(target.text);
      voiceLog("voice_untagged_reply", { utterance: reply.utterance, chunks: chunks.length });
      for (const chunk of chunks) this.sendSentence(reply, chunk);
    }
    const closedAt = reply.stream.closedAt();
    if (closedAt !== null) {
      // The spoken block is complete: end the utterance now so the voice reports the end of playback and the mic reopens, even while the turn keeps writing or running tools.
      this.spokenDone.set(target.id, offset + closedAt);
      voiceLog("voice_spoken_block_closed", { utterance: reply.utterance, busy: view.busy, chunks: reply.seq, ...this.micState() });
      this.closeReply();
    }
    if (done) { this.awaiting = null; this.closeReply(); }
  }

  private sendSentence(reply: LocalReply, chunk: SpokenChunk) {
    const first = !reply.started;
    reply.started = true;
    const seq = reply.seq++;
    if (first) { this.live.set(reply.utterance, reply.target); this.startedReplies.set(reply.utterance, reply); }
    (reply.chunks ??= []).push(chunk);
    const { text, join, textTs } = chunk;
    const sentAt = Date.now();
    voiceLog("voice_chunk", { utterance: reply.utterance, seq, chars: text.length, join: seq === 0 ? null : join, sinceFirstTextMs: sentAt - reply.firstTextAt, sinceTurnSentMs: this.turnSentAt ? sentAt - this.turnSentAt : null, textToSendMs: sentAt - textTs });
    if (first) { this.cancelReopen(); this.set({ speaking: true, spokenMessageId: this.live.get(this.playing ?? this.live.keys().next().value ?? reply.utterance) }); }
    this.touchReply();
    reply.tail = this.track(reply.tail.then(async () => {
      if (reply.failed || reply.cancelled || !this.live.has(reply.utterance)) return;
      if (first) {
        const ready = async () => {
          if (!this.keepsMicDuringPlayback && !this.bargeInArmed) {
            reply.step = "mic_pause";
            await this.bounded(this.listen(false, "reply_start"), MIC_PAUSE_TIMEOUT_MS, "the microphone pause was not acknowledged");
          }
          reply.micPaused = true;
          // The first audio waits for the end of the acknowledgement cue (at most 300 ms).
          reply.step = "cue_wait";
          await this.waitForCue();
          reply.step = "released";
          return !(reply.failed || reply.cancelled || !this.live.has(reply.utterance));
        };
        if (this.io.local!.holdPlayback) {
          // Synthesis of the first chunk starts now, in parallel with closing the mic; only playback waits for the mic to be closed.
          // The gate settles on every path (mic pause failed / timed out, cue, supersede, stop, mute, Just listen, hang-up, hold timeout): the output never waits forever.
          let settle!: (go: boolean) => void, fail!: (error: unknown) => void;
          const gate = new Promise<boolean>((resolve, reject) => { settle = resolve; fail = reject; });
          reply.gate = { pending: true, settle: go => { if (reply.gate!.pending) { reply.gate!.pending = false; settle(go); } }, fail: error => { if (reply.gate!.pending) { reply.gate!.pending = false; fail(error); } } };
          this.replies.set(reply.utterance, reply);
          const settled = ready(); // starts closing the mic now
          this.io.local!.holdPlayback(reply.utterance, gate);
          this.armHoldTimer(reply);
          settled.then(go => reply.gate!.settle(go), error => { reply.gate!.fail(error); this.abortReply(reply, error); });
        } else if (!await ready()) return;
      }
      await this.io.local!.speak(seq === 0 ? { utterance: reply.utterance, seq, text, textTs } : { utterance: reply.utterance, seq, text, join, textTs });
    }).catch(error => this.abortReply(reply, error)));
  }

  private track(p: Promise<void>): Promise<void> {
    this.replyOps++;
    return p.finally(() => { this.replyOps--; this.touchReply(); });
  }
  private touchReply() { this.lastReplyActivity = Date.now(); this.armWatchdog(); }
  private armWatchdog() { if (!this.watchdog) this.watchdog = setInterval(() => this.checkStuck(), 1000); }
  private disarmWatchdog() { if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; } }
  /** Safety net, loud: `speaking` but nothing is queued, in flight or arriving. Logs the full state, then takes the normal finish path so the mic reopens. */
  private checkStuck() {
    if (!this.s.active || !this.s.speaking || !this.local) { if (!this.s.speaking) this.disarmWatchdog(); return; }
    if (this.bargeIn) return; // the reply is paused natively until the barge-in verdict
    const idleMs = Date.now() - this.lastReplyActivity;
    // An utterance is open, the agent's spoken block is closed, and nothing was requested, played or reported for a long time: it will never start by itself.
    const silentMs = Date.now() - Math.max(this.lastReplyActivity, this.lastSpeechEventAt);
    if (!this.reply && this.live.size && !this.playing && silentMs >= OPEN_UTTERANCE_IDLE_MS && [...this.live.keys()].every(id => !this.audible.has(id))) {
      const state = { ...this.micState(), reason: "open_utterance_never_started", silentMs, live: [...this.live.keys()], replies: [...this.replies.keys()], replyOps: this.replyOps, awaiting: !!this.awaiting, busy: this.view.busy, spokenDone: [...this.spokenDone.keys()] };
      console.error(JSON.stringify({ event: "voice_playback_stuck", ...state }));
      voiceLog("voice_playback_stuck", state);
      this.lastReplyActivity = Date.now();
      const stuck = [...this.replies.values()];
      if (stuck.length) for (const reply of stuck) this.abortReply(reply, new Error("the voice reply never started playing"));
      else { void this.io.local!.stop().catch(e => console.warn(JSON.stringify({ event: "voice_call.local_stop_failed", error: message(e) }))); this.finishSpeaking("finish_speaking"); }
      return;
    }
    if (this.replyOps > 0 || idleMs < PLAYBACK_STUCK_MS) return;
    const openClosed = !!this.reply?.started && this.reply.stream.closedAt() !== null;
    if (this.live.size && !openClosed) return; // an utterance is finished or still open: playback may legitimately be long
    const state = { ...this.micState(), idleMs, live: [...this.live.keys()], playing: this.playing ?? null, replyOpen: !!this.reply, replyStreamClosed: openClosed, replyOps: this.replyOps, awaiting: !!this.awaiting, busy: this.view.busy, spokenDone: [...this.spokenDone.keys()] };
    console.error(JSON.stringify({ event: "voice_playback_stuck", ...state }));
    voiceLog("voice_playback_stuck", state);
    this.lastReplyActivity = Date.now();
    if (openClosed) this.closeReply(); else this.finishSpeaking("finish_speaking");
  }

  /** No more sentences for the current reply: tell the engine so it can report the end of speech. */
  private closeReply() {
    const reply = this.reply;
    this.reply = null;
    if (reply?.started) this.finishReply(reply);
  }
  private finishReply(reply: LocalReply) {
    this.touchReply();
    reply.tail = this.track(reply.tail.then(() => { if (!reply.failed && this.live.has(reply.utterance)) return this.io.local!.finish(reply.utterance); }).catch(error => this.abortReply(reply, error)));
  }

  private abortReply(reply: LocalReply, error: unknown) {
    if (reply.failed) return;
    voiceLog("voice_tts_error", { error: message(error), ...this.micState() });
    reply.failed = true;
    this.clearHold(reply); this.replies.delete(reply.utterance);
    reply.gate?.fail(error);
    if (this.reply === reply) this.reply = null;
    this.failLocal("speak", error);
    void this.io.local!.stop().catch(e => console.warn(JSON.stringify({ event: "voice_call.local_stop_failed", error: message(e) })));
    this.finishSpeaking();
  }

  /** Reads text aloud with the microphone paused, like a spoken reply. */
  speak(text: string) { return this.local ? this.speakLocal(text) : this.speakAloud(text); }

  private async speakLocal(text: string) {
    const reply: LocalReply = { utterance: `call-${this.generation}-${++this.replyCount}`, target: "", stream: createSpokenStream(), seq: 0, started: false, failed: false, tail: Promise.resolve(), firstTextAt: Date.now() };
    this.sendSentence(reply, { text, join: "sentence", textTs: Date.now() });
    this.finishReply(reply);
    await reply.tail;
  }
  private async speakAloud(text: string) {
    this.cancelReopen();
    this.set({ speaking: true });
    try {
      if (!this.keepsMicDuringPlayback) await this.listen(false, "speak_aloud");
      await this.io.speak(text);
    } catch (error) {
      voiceLog("voice_tts_error", { error: message(error), ...this.micState() });
      this.fail("Could not read the reply aloud", error);
      this.finishSpeaking();
    }
  }

  /** `tts_end`: the voice finished by itself, so the mic re-opens after `MIC_REOPEN_DELAY_MS`. Anything else (interruption, failure) re-opens it at once. */
  private finishSpeaking(why: "tts_end" | "interrupted" | "finish_speaking" = "finish_speaking") {
    // The reply ended while a barge-in waited: the native player may still be paused, release it.
    if (this.bargeIn) { this.endBargeIn(`finish_${why}`); void this.io.stopSpeaking().catch(error => this.fail("Could not stop speaking", error)); }
    this.stopping = false;
    this.settleGates(false);
    this.replies.clear(); this.audible.clear();
    this.live.clear(); this.startedReplies.clear();
    this.playing = undefined;
    if (!this.s.speaking) return;
    voiceLog("voice_playback_finished", { reason: why, ...this.micState() });
    this.lastTtsEndAt = Date.now();
    this.disarmWatchdog();
    this.set({ speaking: false, spokenMessageId: undefined });
    this.cancelReopen();
    if (!this.s.active || this.s.muted) return;
    if (this.keepsMicDuringPlayback) {
      // Duplex keeps the mic live through playback, so nothing reopens it here unless the OS took it away meanwhile.
      if (this.s.engine === "paused" && this.wantListening) void this.recoverMic(`playback_${why}`);
      return;
    }
    // Armed voice barge-in: the native layer monitors the mic for the whole reply. The usual delayed `listen(true)` below is the controller's "the reply is over" signal to it
    // (native `resume` with nothing left to play ends the playback phase and reopens normal listening).
    if (why === "tts_end") {
      this.reopenTimer = setTimeout(() => {
        this.reopenTimer = null;
        if (this.s.active && !this.s.muted && !this.s.speaking) void this.run("Could not resume the microphone", this.listen(true, "tts_end_delayed"));
      }, MIC_REOPEN_DELAY_MS);
      return;
    }
    void this.run("Could not resume the microphone", this.listen(true, why));
  }
  private cancelReopen() { if (this.reopenTimer) { clearTimeout(this.reopenTimer); this.reopenTimer = null; } }

  /** The only caller of `io.setListening`: every mic open/close is logged with why, so a stray segment can be lined up against it. */
  private listen(on: boolean, reason: string, tap?: number, hold = false): Promise<void> {
    voiceLog("voice_listening", { on, reason, speaking: this.s.speaking, muted: this.s.muted, replyUtterance: this.reply?.utterance ?? null });
    this.wantListening = on;
    return tap ? this.io.setListening(on, tap, hold) : this.io.setListening(on);
  }

  private micState() { return { engine: this.s.engine, wantListening: this.wantListening, muted: this.s.muted, speaking: this.s.speaking, duplex: !!this.io.duplex }; }

  /** The engine says `paused` but JS did not ask for it (duplex only): the OS interrupted the mic. Recover now, or after playback if a reply is speaking. */
  private onEnginePaused() {
    if (!this.io.duplex || !this.s.active || this.s.muted || !this.wantListening) return;
    voiceLog("voice_mic_paused_unrequested", this.micState());
    if (this.s.speaking) { voiceLog("voice_recovery_deferred", { until: "playback_end", ...this.micState() }); return; }
    void this.recoverMic("engine_paused");
  }

  /** Bounded reopen of the mic: a few attempts with backoff, then one visible, specific message. Never silent, never a bare generic error. */
  private async recoverMic(why: string): Promise<void> {
    if (this.recovering) { voiceLog("voice_recovery_skipped", { why, reason: "already_recovering" }); return; }
    this.recovering = true;
    const token = this.generation;
    const ok = () => token === this.generation && this.s.active && !this.s.muted && this.wantListening;
    try {
      for (let attempt = 1; attempt <= MIC_RECOVERY_DELAYS_MS.length; attempt++) {
        const wait = MIC_RECOVERY_DELAYS_MS[attempt - 1];
        if (wait) await new Promise<void>(resolve => setTimeout(resolve, wait));
        if (!ok()) { voiceLog("voice_recovery_cancelled", { why, attempt, ...this.micState() }); return; }
        voiceLog("voice_recovery_attempt", { why, attempt, ...this.micState() });
        try {
          await this.listen(true, `recover_${why}_${attempt}`);
          voiceLog("voice_recovery_ok", { why, attempt });
          if (this.micError) { this.micError = null; this.set({}); }
          return;
        } catch (error) {
          voiceLog("voice_recovery_failed", { why, attempt, error: message(error) });
        }
      }
      if (!ok()) return;
      voiceLog("voice_recovery_exhausted", { why, ...this.micState() });
      this.micError = MIC_INTERRUPTED_MESSAGE;
      this.set({});
    } finally {
      if (token === this.generation) this.recovering = false;
    }
  }
}

let remoteHandler: (event: CallEvent) => void = () => {};
const remote = remoteSpeech(desktopSpeechConnection, e => remoteHandler(e));
const TAURI_DETECTOR_SILENCE_MS = 700;
export const tauriCallIo: CallIo = {
  duplex: true,
  /** Shorter than the engine's 1.0 s default: the end-of-turn model, not the silence length, decides when the turn is over. */
  detectorSilenceMs: TAURI_DETECTOR_SILENCE_MS,
  start: () => { tauriCallIo.duplex = true; return invoke("voice_call_start", { silenceMs: TAURI_DETECTOR_SILENCE_MS }); },
  stop: () => invoke("voice_call_stop"),
  setListening: listening => invoke("voice_call_set_listening", { listening }),
  speak: async text => { if (!await remote.speak(text)) await invoke("voice_speak", { text }); },
  stopSpeaking: async () => { remote.stop(); await invoke("voice_stop_speaking"); },
  local: tauriLocalSpeech,
  async listen(handler) {
    remoteHandler = handler;
    const offs = await Promise.all([
      listen<{ level: number }>("voice-call://level", e => handler({ type: "level", level: e.payload.level })),
      listen<{ state: EngineState; error?: string; errorKind?: CallErrorKind }>("voice-call://state", e => handler({ type: "state", state: e.payload.state, error: e.payload.error, errorKind: e.payload.errorKind })),
      listen<{ reason?: string }>("voice-call://skipped", e => handler({ type: "notice", kind: "skipped", reason: e.payload?.reason })),
      listen("voice-call://notice", () => handler({ type: "notice", kind: "forced_cut" })),
      // Keep capture armed for interruptions and surface the acoustic limitation.
      listen<{ message?: string }>("voice-call://half-duplex", e => { handler({ type: "notice", kind: "half_duplex", message: e.payload?.message }); }),
      listen<{ message?: string }>("voice-call://dictionary-notice", e => { handler({ type: "notice", kind: "dictionary", message: e.payload?.message }); }),
      listen<{ confirmedAtMs?: number }>("voice-call://speech-start", e => handler({ type: "speech-start", confirmedAtMs: e.payload?.confirmedAtMs })),
      listen<{ text: string; turnComplete?: number | null }>("voice-call://segment", e => handler({ type: "segment", text: e.payload.text, turnComplete: e.payload.turnComplete })),
      listen<{ utterance?: string }>("voice-tts://start", e => handler({ type: "tts-start", utterance: e.payload?.utterance })),
      listen<{ utterance?: string }>("voice-tts://end", e => handler({ type: "tts-end", utterance: e.payload?.utterance })),
      listen<LocalVoiceStatus>("voice-local://status", e => handler({ type: "local-status", status: e.payload })),
      listen<{ level: "error" | "warn"; code: string; message: string }>("voice-local://notice", e => handler({ type: "local-notice", level: e.payload.level, code: e.payload.code, message: e.payload.message })),
      listen<LocalPlayed>("voice-local://played", e => handler({ type: "local-played", played: e.payload })),
    ]);
    return () => offs.forEach(off => off());
  },
};

// Only one call at a time, app-wide: the active call's thread id lives in a tiny store.
let activeThread: string | null = null;
const registry = new Set<() => void>();
const setActiveThread = (id: string | null) => { activeThread = id; registry.forEach(fn => fn()); };
const subscribeActive = (fn: () => void) => { registry.add(fn); return () => { registry.delete(fn); }; };

export function useActiveVoiceThread() {
  return useSyncExternalStore(subscribeActive, () => activeThread);
}

/** The snapshot without its mic `levels` (which change ~25x/s); the previous object comes back while every other field is unchanged, so a subscriber only wakes for real state changes. */
export function coarseCallSnapshot(prev: CallSnapshot | null, next: CallSnapshot): CallSnapshot {
  if (prev) {
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    let same = true;
    for (const key of keys) {
      if (key === "levels") continue;
      if (!Object.is((prev as Record<string, unknown>)[key], (next as Record<string, unknown>)[key])) { same = false; break; }
    }
    if (same) return prev;
  }
  const { levels: _levels, ...rest } = next;
  return rest;
}

const NO_LEVELS: number[] = [];
const noopUnsubscribe = () => {};
/** Live mic levels for a leaf that draws them (the ribbon). Falls back to `snapshot.levels` when `call` is not a live controller. */
export function useCallLevels(call: Pick<VoiceCallController, "subscribe" | "getSnapshot"> | null | undefined, snapshot: Pick<CallSnapshot, "levels">): number[] {
  const live = typeof call?.subscribe === "function" && typeof call?.getSnapshot === "function";
  const fromController = useSyncExternalStore(
    fn => live ? call!.subscribe(fn) : noopUnsubscribe,
    () => live ? call!.getSnapshot().levels : undefined,
  );
  return (live ? fromController : snapshot.levels) ?? NO_LEVELS;
}

export function useVoiceCall({ threadId, enabled, thread, view, io = tauriCallIo, prefs, onSegment, coarse = false }: { threadId: string; enabled: boolean; thread: CallThread; view: ThreadView; io?: CallIo; prefs?: CallPrefs; onSegment?: SegmentInterceptor; /** Omit the mic `levels` from `snapshot` so the caller does not re-render ~25x/s; leaves that draw levels read them with `useCallLevels`. */ coarse?: boolean }) {
  const latest = useRef({ id: threadId, thread });
  // Keep each call attached to its original pane even during navigation renders.
  if (latest.current.id !== threadId) latest.current = { id: threadId, thread };
  else latest.current.thread = thread;
  const interceptor = useRef(onSegment);
  interceptor.current = onSegment;
  const controller = useRef<VoiceCallController | null>(null);
  const subscribe = (fn: () => void) => controller.current ? controller.current.subscribe(fn) : () => {};
  const lastCoarse = useRef<CallSnapshot | null>(null);
  const snapshot = useSyncExternalStore(subscribe, () => {
    const full = controller.current?.getSnapshot() ?? null;
    if (!coarse || !full) return full;
    return (lastCoarse.current = coarseCallSnapshot(lastCoarse.current, full));
  });
  const active = useActiveVoiceThread();
  // Local voice (on-device spoken replies) is the only thing that can turn speech on; the status is kept fresh by the store.
  const speech = useSpeechOutput();
  const satellite = speech?.kind === "satellite" ? speech : null;
  useDesktopCallDebug(!!snapshot?.active && !satellite);
  const localSnapshot = useLocalVoice(!!io.local && !satellite);

  // The owner is the workspace, or a persistent call entry point such as DashboardCall.
  useEffect(() => () => {
    if (controller.current && activeThread === threadId) { void controller.current.end("teardown"); controller.current = null; setActiveThread(null); }
  }, [threadId]);

  useEffect(() => { controller.current?.observeThread(view); }, [view.busy, view.messages, view.failed, snapshot?.active]);

  // Esc stops read-out.
  useEffect(() => {
    if (!snapshot?.speaking) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); controller.current?.stopSpeaking(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [snapshot?.speaking]);

  return {
    snapshot: snapshot && (activeThread === threadId || (!snapshot.active && snapshot.failed)) ? snapshot : null,
    canStart: enabled && (active === null || active === threadId),
    otherActive: active !== null && active !== threadId,
    controller: controller.current,
    speak(text: string) { return controller.current?.speak(text); },
    start() {
      if (!enabled || activeThread) return;
      const binding = latest.current;
      const base = prefs ?? loadCallPrefs();
      const local = !!io.local && !!localSnapshot.status?.enabled;
      // Satellites speak through the satellite SpeechOutput (the host Mac's voice, device voice as fallback); the Speak toggle is persisted.
      const persisted = loadCallSpeak();
      const speak = satellite ? persisted : initialHostSpeak(base.speak, local, persisted);
      voiceLog("voice_call.speak_pref_loaded", { speak, source: "freddai.call.speak", persisted, satellite: !!satellite, local });
      const c = satellite
        ? new VoiceCallController({ ...io, speech: satellite }, () => binding.thread, { ...base, speak, local: true }, SEND_DELAY_MS, () => interceptor.current, threadId)
        : new VoiceCallController(io, () => binding.thread, { ...base, speak, local }, SEND_DELAY_MS, () => interceptor.current, threadId);
      controller.current = c;
      setActiveThread(threadId);
      c.observeThread(view);
      void c.begin();
    },
    end(reason: CallEndReason = "user") {
      const c = controller.current;
      setActiveThread(null);
      void c?.end(reason);
    },
  };
}
