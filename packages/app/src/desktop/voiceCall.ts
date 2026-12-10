import { remoteSpeech } from "../conversation/remoteSpeech";
import { desktopSpeechConnection } from "./commander/SpeechSettings";
/** Hands-free voice call: bundling / interrupt / speak state machine (framework-free, unit-testable) plus its Tauri binding and React hook. */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { VOICE_CALL_SUFFIX, createSpokenStream, extractSpoken, hasSpeech, type SpokenChunk, type SpokenStream } from "../conversation/voiceCallMarkup";
import { ACK_CUE_MS, loadAckCue, playAckCue, primeAckCue, saveAckCue } from "../conversation/ackCue";
import { setVoiceLogSink, voiceLog } from "../conversation/voiceLog";
import { tauriLocalSpeech, useLocalVoice, localIoFromSpeech, logPlayed, type LocalPlayed, type LocalSpeechIo, type LocalVoiceStatus } from "./localVoice";
import { useSpeechOutput, type SpeechEvent, type SpeechOutput } from "../conversation/speechOutput";

export type CallMode = "interrupt" | "queue";
export type EngineState = "idle" | "listening" | "speech" | "transcribing" | "paused" | "error";
export const SEND_DELAY_MS = 700;
// Whisper can punctuate an unfinished fragment as a sentence when the speaker pauses.
const CONTINUATION_GRACE_MS = 3000;
function soundsUnfinished(text: string): boolean {
  return /(?:[,;:…—–-]|\.{3})\s*$/u.test(text)
    || /\b(?:and|or|but|because|although|unless|including|the|an|my|your|our|their|to|with|for|that is|which is|let me think|how do I put it|um|uh)[.!?]*\s*$/iu.test(text);
}

export type CallEvent =
  | { type: "level"; level: number }
  | { type: "state"; state: EngineState; error?: string }
  | { type: "speech-start" }
  | { type: "segment"; text: string }
  /** The user's speech segment just ended and will be transcribed and sent (phone transport; the desktop engine's `speech` -> `transcribing` state change is the same signal). */
  | { type: "segment-end" }
  /** Transient hint from the engine: a segment was dropped as empty/hallucinated, or the 60 s force cut fired. */
  | { type: "notice"; kind: "skipped" | "forced_cut" | "half_duplex"; message?: string; /** Why a segment was dropped (desktop engine): "quiet" = near-silent audio. */ reason?: string }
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

export type CallIo = {
  duplex?: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  setListening(listening: boolean): Promise<void>;
  speak(text: string): Promise<void>;
  stopSpeaking(): Promise<void>;
  /** Subscribes to backend events; resolves to an unsubscribe function. */
  listen(handler: (event: CallEvent) => void): Promise<() => void>;
  /** On-device speech (desktop only). Absent on the phone companion / web. */
  local?: LocalSpeechIo;
  /** Satellite speech (phone, tablet, satellite Mac). When set it replaces `local`, and the transport's own tts-start/tts-end events are ignored. */
  speech?: SpeechOutput;
};
/** What the call needs from the thread it is attached to. Read through a getter so it is always the latest render's. */
export type CallThread = {
  isBusy(): boolean;
  /** The app's existing Stop action for the thread. */
  stopTurn(): Promise<void>;
  /** The app's existing send path (queues itself when the thread is busy). Rejects on failure. */
  sendText(text: string): Promise<void>;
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
  levels?: number[];
  active: boolean; engine: EngineState; error: string | null; pending: string;
  failed?: string;
  /** Short transient line ("Didn't catch that"); cleared automatically. */
  notice?: string | null;
  spokenMessageId?: string; speaking: boolean; muted: boolean; speak: boolean; mode: CallMode;
  /** Local voice model is loading: silence is expected. */
  voiceLoading?: boolean;
  /** Sticky info line for the whole call, e.g. "Using device voice: …". */
  voiceNotice?: string | null;
  /** True when this call can speak replies on a satellite and the Speak toggle applies. */
  speakable?: boolean;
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
/** Satellites (phone, tablet, satellite Mac) speak replies unless the user turned it off. Separate from the legacy prefs above. */
export function loadSatelliteSpeak(): boolean {
  try { return localStorage.getItem(SPEAK_KEY) !== "false"; } catch { return true; }
}
export function saveSatelliteSpeak(speak: boolean) {
  try { localStorage.setItem(SPEAK_KEY, String(speak)); } catch (error) { console.error("voice_call.speak_pref_save_failed", error); }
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
const LOCAL_PREFIX = "Local voice: ";
const LOCAL_NOT_SET_UP = `${LOCAL_PREFIX}not set up — open Voice settings`;
type LocalReply = { utterance: string; target: string; stream: SpokenStream; seq: number; started: boolean; failed: boolean; cancelled?: boolean; tail: Promise<void>; firstTextAt: number };
/** Two cues closer than this are the same segment reported twice. */
const CUE_DEDUPE_MS = 600;
/** The mic stays closed this long after the cue ends, so its tail is not heard as speech. */
const CUE_MIC_TAIL_MS = 150;
const SKIPPED_NOTICE = "Didn't catch that";
const QUIET_NOTICE = "Ignored quiet audio";
/** After the last live utterance ends the mic stays closed this long, so the tail of the voice (still in the output device buffer) is not heard as speech. */
export const MIC_REOPEN_DELAY_MS = 250;
const FORCED_CUT_NOTICE = "Couldn't hear a pause, sent anyway";

export class VoiceCallController {
  private s: CallSnapshot;
  private listeners = new Set<() => void>();
  private pendingParts: string[] = [];
  private failedParts: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private reopenTimer: ReturnType<typeof setTimeout> | null = null;
  private unlisten: (() => void) | null = null;
  private generation = 0;
  private sendTail: Promise<void> = Promise.resolve();
  private view: ThreadView = { busy: false, messages: [] };
  private engineError: string | null = null;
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
  /** Set on every send (spoken replies or not): lets a failed turn be announced. `baseline` is the last user message before the send. */
  private turnWatch: { baseline: string | null } | null = null;
  private voiceNotice: string | null = null;
  private unlistenSpeech: (() => void) | null = null;
  /** Ack cue: when the last one was played / ends, the pending mic-resume timer and the pending "wait for the cue tail" before speech. */
  private lastCueAt = 0;
  private cueEndsAt = 0;
  private cueResume: ReturnType<typeof setTimeout> | null = null;
  private cueWait: { timer: ReturnType<typeof setTimeout>; resolve: () => void } | null = null;
  /** Epoch ms when the user's last turn was handed to the thread (timing logs). */
  private turnSentAt = 0;
  private lastTtsEndAt = 0;
  /** Utterances handed to the speech engine whose `end` has not arrived yet; the call keeps speaking (mic closed) until all have ended. */
  private live = new Map<string, string>();
  private playing?: string;
  /** "Just listen": transcribed segments collected in order, sent as ONE message when it is switched off or the call ends. */
  private listenOnly = false;
  private listenBuffer: string[] = [];

  constructor(private io: CallIo, private getThread: () => CallThread, prefs: CallPrefs, private delayMs = SEND_DELAY_MS, private getInterceptor: () => SegmentInterceptor | undefined = () => undefined, private recoveryKey?: string) {
    if (recoveryKey) {
      try { const saved: unknown = JSON.parse(localStorage.getItem(`freddai.voiceCall.unsent.${recoveryKey}`) || "[]"); if (Array.isArray(saved)) this.failedParts = saved.filter((v): v is string => typeof v === "string"); } catch (error) { console.warn("voice_call.recovery_read_failed", error); }
    }
    // A satellite SpeechOutput takes the place of the host's raw local commands.
    if (io.speech) this.io = { ...io, local: localIoFromSpeech(io.speech) };
    this.local = !!prefs.local && !!this.io.local;
    if (prefs.local && !this.io.local) this.localError = `${LOCAL_PREFIX}not available in this app`;
    this.s = { failed: this.failedParts.join("\n\n"), active: false, engine: "idle", error: null, pending: "", speaking: false, muted: false, speak: prefs.speak || (this.local && !io.speech), speakable: !!io.speech, mode: prefs.mode, startedAt: null, ackCue: loadAckCue() };
  }

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getSnapshot = () => this.s;

  private set(patch: Partial<CallSnapshot>) {
    this.s = { ...this.s, ...patch, pending: this.pendingParts.join(" "), failed: this.failedParts.join("\n\n"), error: this.actionError ?? this.engineError ?? this.localError, voiceNotice: this.voiceNotice, ...this.listenFields() };
    this.listeners.forEach(fn => fn());
  }
  private listenFields(): Pick<CallSnapshot, "listenOnly" | "listenWords" | "listenPreview"> {
    if (!this.listenOnly) return { listenOnly: false, listenWords: 0, listenPreview: "" };
    const text = this.listenBuffer.join(" ");
    const words = text.split(/\s+/).filter(Boolean).length;
    return { listenOnly: true, listenWords: words, listenPreview: text.length > 90 ? `…${text.slice(-89).trimStart()}` : text };
  }
  private fail(where: string, error: unknown) {
    console.error(JSON.stringify({ event: "voice_call.error", where, error: message(error) }));
    this.actionError = `${where}: ${message(error)}`;
    this.set({});
  }
  private run(where: string, work: Promise<unknown>) { return work.catch(error => this.fail(where, error)); }

  async begin() {
    if (this.s.active) return;
    const token = ++this.generation;
    this.actionError = null; this.engineError = null;
    this.micReady = false; this.micChangePending = false;
    this.localReady = true;
    this.listenOnly = false; this.listenBuffer = [];
    this.set({ active: true, engine: "idle", muted: false, startedAt: Date.now(), ackCue: loadAckCue() });
    primeAckCue(); // the call-start gesture lets the cue play later, without one
    try {
      const off = await this.io.listen(event => this.handle(event));
      if (token !== this.generation) { off(); return; }
      this.unlisten = off;
      this.unlistenSpeech = this.io.speech?.subscribe(event => this.handle({ type: "speech", event })) ?? null;
      await this.io.start();
      if (token !== this.generation) return;
      this.micReady = true;
      if (this.s.muted) void this.changeListening(false);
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

  async end() {
    if (!this.s.active) return;
    this.generation++;
    // Deliver already-transcribed speech even if hangup beats the bundling timer. Just-listen text is part of that: never lose it.
    this.moveListenToPending();
    void this.flush("hangup");
    this.clearTimer();
    if (this.noticeTimer) { clearTimeout(this.noticeTimer); this.noticeTimer = null; }
    this.cancelReopen();
    this.pendingParts = [];
    this.listenOnly = false; this.listenBuffer = [];
    this.awaiting = null; this.turnWatch = null;
    this.cancelCue();
    if (this.cueResume) { clearTimeout(this.cueResume); this.cueResume = null; }
    this.reply = null;
    this.live.clear();
    this.localError = null;
    this.voiceNotice = null;
    this.unlisten?.(); this.unlisten = null;
    this.unlistenSpeech?.(); this.unlistenSpeech = null;
    this.set({ active: false, speaking: false, engine: "idle", startedAt: null, notice: null, voiceLoading: false });
    // With local voice the call only ever talks to the local engine: stop it and free the helper's memory.
    const local = this.local ? this.io.local : undefined;
    const results = await Promise.allSettled([this.io.stop(), local ? local.stop().then(() => local.release()) : this.io.stopSpeaking()]);
    for (const r of results) if (r.status === "rejected") console.error(JSON.stringify({ event: "voice_call.end_failed", error: message(r.reason) }));
    try { await this.getThread().purgeVoiceQueue?.(); } catch (error) { console.warn(JSON.stringify({ event: "voice_call.queue_purge_failed", error: message(error) })); }
  }

  setSpeak(speak: boolean) {
    if (this.io.speech) {
      // Satellite Speak toggle: persisted on its own key; turning it off silences the current reply and suppresses the voice suffix.
      saveSatelliteSpeak(speak);
      this.set({ speak });
      if (!speak) {
        this.awaiting = null; this.cancelCue(); this.reply = null;
        void this.io.speech.stop().catch(error => this.fail("Could not stop speaking", error));
        this.finishSpeaking("interrupted");
      } else if (this.s.active) void this.prepareLocal(this.generation);
      return;
    }
    if (!speak) { this.awaiting = null; this.stopSpeaking(); }
    this.set({ speak }); saveCallPrefs({ speak, mode: this.s.mode });
  }
  /** The "Acknowledgement sound" setting: persisted, takes effect at the next segment end. */
  setAckCue(on: boolean) { saveAckCue(on); this.set({ ackCue: on }); }
  setMode(mode: CallMode) { this.set({ mode }); saveCallPrefs({ speak: this.s.speak, mode }); }
  retryFailed() {
    if (!this.failedParts.length) return;
    this.pendingParts.unshift(...this.failedParts);
    this.failedParts = [];
    this.actionError = null;
    this.clearTimer();
    void this.flush("retry_unsent");
  }
  dismissError() { this.actionError = null; this.engineError = null; this.set({}); }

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
   * "Just listen" switch. ON: keep transcribing but send nothing and stay silent; each segment is buffered in order.
   * OFF: the whole buffer goes out as one message (raw dictation, no summarising) and the call carries on as usual; an empty buffer sends nothing.
   */
  setListenOnly(on: boolean) {
    if (!this.s.active || on === this.listenOnly) return;
    if (on) {
      // Anything already waiting for the pause timer belongs to the same stretch of speech.
      this.clearTimer();
      this.listenBuffer = this.pendingParts.splice(0);
      this.listenOnly = true;
      this.awaiting = null; this.turnWatch = null;
      this.cancelCue();
      if (this.s.speaking) this.stopSpeaking();
      voiceLog("voice_listen_only", { on: true, buffered: this.listenBuffer.length });
      this.set({});
      return;
    }
    this.listenOnly = false;
    const sent = this.moveListenToPending();
    voiceLog("voice_listen_only", { on: false, sending: sent, chars: this.pendingParts.join(" ").length });
    this.set({});
    if (sent) void this.flush("listen_only_send");
  }

  toggleListenOnly() { this.setListenOnly(!this.listenOnly); }

  toggleMute() {
    if (!this.s.active || this.micChangePending) return;
    const muted = !this.s.muted;
    this.cancelReopen();
    const cueHoldingMic = this.cueResume !== null;
    if (this.cueResume) { clearTimeout(this.cueResume); this.cueResume = null; }
    this.set({ muted, levels: [] });
    if (this.micReady && (muted || this.io.duplex || (!this.s.speaking && !cueHoldingMic))) {
      void this.changeListening(!muted);
    }
  }

  private async changeListening(on: boolean) {
    const token = this.generation;
    this.micChangePending = true;
    try {
      await this.listen(on, "mute_toggle");
    } catch (error) {
      if (token !== this.generation) return;
      this.set({ muted: on });
      this.fail(on ? "Could not resume the microphone" : "Could not pause the microphone", error);
    } finally {
      if (token === this.generation) this.micChangePending = false;
    }
  }

  stopReadingMessage() {
    if (!this.io.duplex || !this.local) { this.stopSpeaking(); return; }
    const id = this.playing ?? this.live.keys().next().value;
    if (!id) return;
    if (this.reply?.utterance === id) {
      this.reply.cancelled = true;
      this.reply = null;
      this.awaiting = null;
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
    if (this.local) {
      // Barge-in / Stop / Esc: silence the engine and stop feeding the rest of this reply.
      this.awaiting = null; this.cancelCue(); this.reply = null;
      void this.io.local!.stop().catch(error => this.fail("Could not stop speaking", error)).finally(() => this.finishSpeaking("interrupted"));
      return;
    }
    void this.io.stopSpeaking().catch(error => this.fail("Could not stop speaking", error)).finally(() => this.finishSpeaking("interrupted"));
  }

  handle(event: CallEvent) {
    if (!this.s.active) return;
    switch (event.type) {
      case "level":
        this.set({ levels: [...(this.s.levels ?? []).slice(-23), this.s.muted || this.s.speaking ? 0 : Math.max(0, Math.min(1, event.level))] });
        break;
      case "state":
        this.engineError = event.state === "error" ? event.error || "The voice engine reported an error." : null;
        // The desktop engine's earliest "segment ended, it will be sent" signal is speech -> transcribing.
        if (event.state === "transcribing" && this.s.engine === "speech") this.onSegmentEnd();
        // While the cue holds the mic closed, the engine's own "paused" is not shown (it is not the user's pause).
        if (event.state === "paused" && this.cueResume) break;
        this.set({ engine: event.state });
        if (event.state === "listening" && this.pendingParts.length && !this.timer) this.armTurnTimer();
        if (event.state === "listening" && this.awaiting) this.observeThread(this.view);
        break;
      case "speech-start": if (!this.s.muted) this.onSpeechStart(); break;
      case "segment": this.onSegment(event.text); break;
      case "segment-end": this.onSegmentEnd(); break;
      case "local-played": logPlayed(event.played); break;
      case "notice": if (event.kind === "half_duplex") break; /* behaviour only (io.duplex=false); no warning is shown */ this.showNotice(event.kind === "forced_cut" ? FORCED_CUT_NOTICE : event.reason === "quiet" ? QUIET_NOTICE : SKIPPED_NOTICE); break;
      // With a SpeechOutput the output's own events are the only source of speaking state (the device voice's tts events must not end a reply early).
      case "tts-start": if (this.io.speech) break;
        if (event.utterance) {
          if (!this.live.has(event.utterance)) break;
          this.playing = event.utterance;
          this.set({ spokenMessageId: this.live.get(event.utterance) });
        } this.cancelReopen(); if (this.local) this.localError = null; this.set({ speaking: true }); break;
      case "tts-end": {
        if (this.io.speech) break;
        // The host engine reports one end per utterance without naming it: the oldest one ended.
        const oldest = event.utterance ?? this.live.keys().next().value;
        if (oldest !== undefined) this.live.delete(oldest);
        if (this.playing === oldest) this.playing = undefined;
        if (this.live.size) { voiceLog("voice_finish_speaking_deferred", { stillQueued: [...this.live] }); break; }
        this.finishSpeaking("tts_end");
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

  private onSpeechEvent(event: SpeechEvent) {
    const ours = event.type === "notice" || event.utterance.startsWith("call-");
    if (!ours) return;
    if (event.type === "start" || event.type === "end") voiceLog("voice_speech_event", { type: event.type, utterance: event.utterance, speaking: this.s.speaking, currentReply: this.reply?.utterance ?? null });
    switch (event.type) {
      case "loading": this.set({ voiceLoading: true }); break;
      case "start": this.cancelReopen(); this.localError = null; this.set({ voiceLoading: false, speaking: true }); break;
      case "end":
        this.set({ voiceLoading: false });
        this.live.delete(event.utterance);
        if (this.live.size) { voiceLog("voice_finish_speaking_deferred", { ended: event.utterance, stillQueued: [...this.live] }); break; }
        this.finishSpeaking("tts_end");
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
    this.live.clear();
  }

  private onSpeechStart() {
    if (this.io.duplex) this.clearTimer();
    voiceLog("voice_input_started", { engine: this.s.engine, speaking: this.s.speaking, queuedUtterances: this.live.size });
    // A new sound must not strand an already-completed utterance indefinitely.
    if (this.s.speaking) this.stopSpeaking();
    if (this.s.mode === "interrupt" && !this.listenOnly && this.getThread().isBusy()) {
      void this.getThread().stopTurn().catch(error => this.fail("Could not stop the agent", error));
    }
  }

  private showNotice(notice: string) {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.set({ notice });
    this.noticeTimer = setTimeout(() => { this.noticeTimer = null; this.set({ notice: null }); }, NOTICE_MS);
  }

  private onSegment(raw: string) {
    const text = raw.trim();
    if (!text) return;
    if (this.listenOnly) {
      this.listenBuffer.push(text);
      voiceLog("voice_listen_segment", { text, chars: text.length, segments: this.listenBuffer.length });
      this.set({});
      return;
    }
    if (this.getInterceptor()?.(text) === "consume") return;
    this.pendingParts.push(text);
    voiceLog("voice_segment", { text, chars: text.length, speaking: this.s.speaking, sinceTtsEndMs: this.lastTtsEndAt ? Date.now() - this.lastTtsEndAt : null, sinceCueMs: this.lastCueAt ? Date.now() - this.lastCueAt : null });
    this.set({});
    this.armTurnTimer();
  }

  private armTurnTimer() {
    this.clearTimer();
    const unfinished = this.io.duplex && soundsUnfinished(this.pendingParts.at(-1) ?? "");
    const delayMs = unfinished ? Math.max(CONTINUATION_GRACE_MS, this.delayMs) : this.delayMs;
    voiceLog("voice_turn_timer", { segments: this.pendingParts.length, delayMs, unfinished: !!unfinished });
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delayMs);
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

  private async flush(reason = "autosend_timer") {
    if (!this.pendingParts.length || (reason === "autosend_timer" && (this.s.engine === "speech" || (this.io.duplex && this.s.engine === "transcribing")))) return;
    const segments = this.pendingParts.length;
    const text = this.pendingParts.join(" ");
    const now = Date.now();
    voiceLog("voice_send", { text, chars: text.length, segments, reason, speaking: this.s.speaking, sinceTtsEndMs: this.lastTtsEndAt ? now - this.lastTtsEndAt : null, sinceCueMs: this.lastCueAt ? now - this.lastCueAt : null, delayMs: this.delayMs });
    if (!hasSpeech(text)) { this.pendingParts = []; this.set({}); return; }
    const speak = this.s.speak && (!this.local || this.localReady);
    this.closeReply();
    const baseline = this.view.messages[this.lastTaggedUser()]?.id ?? null;
    this.pendingParts = [];
    this.awaiting = speak ? { baseline } : null;
    this.turnWatch = { baseline: this.lastUserId() };
    this.set({});
    this.turnSentAt = Date.now();
    try {
      const dispatch = this.sendTail.then(() => this.getThread().sendText(speak ? text + (reason === "listen_only_send" ? LONG_DICTATION_SUFFIX : VOICE_CALL_SUFFIX) : text));
      this.sendTail = dispatch.catch(() => {});
      await dispatch;
      console.debug("voice_call.autosend_dispatched", { segments });
      if (!this.failedParts.length) this.actionError = null;
      this.saveFailed();
      this.set({});
    } catch (error) {
      this.failedParts.push(text);
      this.saveFailed();
      this.awaiting = null; this.turnWatch = null;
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
    if (this.s.engine === "speech" || this.pendingParts.length) return;
    this.checkFailedTurn(view);
    if (this.local) { this.feedLocal(view); return; }
    if (!this.s.active || !this.awaiting || view.busy || this.s.speaking || this.timer || this.pendingParts.length) return;
    const index = this.lastTaggedUser(view.messages);
    if (index < 0 || view.messages[index].id === this.awaiting.baseline) return;
    const replies = view.messages.slice(index + 1).filter(m => m.role === "assistant" && m.text.trim());
    if (!replies.length) return;
    this.awaiting = null;
    const text = extractSpoken((replies.find(m => m.text.includes("<spoken>")) ?? replies[0]).text);
    if (text) {
      this.set({ spokenMessageId: (replies.find(m => m.text.includes("<spoken>")) ?? replies[0]).id });
      void this.speakAloud(text);
    }
  }

  /**
   * A call turn that ended in a failed thread adds no assistant message, so without this the call would wait forever.
   * Only counts once the sent message is in the transcript (a stale failure from before the send must not fire), the thread is idle and failed.
   * The call stays live: the line is shown, spoken when the call speaks, and the next utterance is sent as usual.
   */
  private checkFailedTurn(view: ThreadView) {
    const watch = this.turnWatch;
    if (!this.s.active || !watch || view.busy) return;
    if (this.lastUserId(view.messages) === watch.baseline) return;
    this.turnWatch = null;
    if (!view.failed) return; // the turn finished normally
    this.awaiting = null;
    const line = failureLine(view.failed);
    console.error(JSON.stringify({ event: "voice_call.turn_failed", error: view.failed, line }));
    voiceLog("voice_turn_failed", { error: view.failed, line });
    this.actionError = line;
    this.set({});
    if (this.s.speak && (!this.local || this.localReady)) void this.speak(line);
  }

  /** Streams the assistant's `<spoken>` block to the local engine sentence by sentence while the turn is busy, then finishes the utterance. */
  private feedLocal(view: ThreadView) {
    if (!this.s.active || !this.awaiting || !this.localReady) return;
    const index = this.lastTaggedUser(view.messages);
    if (index < 0 || view.messages[index].id === this.awaiting.baseline) return;
    const replies = view.messages.slice(index + 1).filter(m => m.role === "assistant" && m.text.trim());
    const target = replies.find(m => m.text.includes("<spoken>")) ?? replies[replies.length - 1];
    if (!target) return;
    if (!this.reply || this.reply.target !== target.id) {
      if (this.reply?.started) this.closeReply();
      this.reply = { utterance: `call-${this.generation}-${++this.replyCount}`, target: target.id, stream: createSpokenStream(), seq: 0, started: false, failed: false, tail: Promise.resolve(), firstTextAt: Date.now() };
    }
    const reply = this.reply;
    const done = !view.busy && !this.timer && !this.pendingParts.length;
    for (const chunk of reply.stream.push(target.text, done)) this.sendSentence(reply, chunk);
    if (done) { this.awaiting = null; this.closeReply(); }
  }

  private sendSentence(reply: LocalReply, chunk: SpokenChunk) {
    const first = !reply.started;
    reply.started = true;
    const seq = reply.seq++;
    if (first) this.live.set(reply.utterance, reply.target);
    const { text, join, textTs } = chunk;
    const sentAt = Date.now();
    voiceLog("voice_chunk", { utterance: reply.utterance, seq, chars: text.length, join: seq === 0 ? null : join, sinceFirstTextMs: sentAt - reply.firstTextAt, sinceTurnSentMs: this.turnSentAt ? sentAt - this.turnSentAt : null, textToSendMs: sentAt - textTs });
    if (first) { this.cancelReopen(); this.set({ speaking: true, spokenMessageId: this.live.get(this.playing ?? this.live.keys().next().value ?? reply.utterance) }); }
    reply.tail = reply.tail.then(async () => {
      if (reply.failed || reply.cancelled || !this.live.has(reply.utterance)) return;
      if (first) {
        if (!this.io.duplex) await this.listen(false, "reply_start");
        // The first audio waits for the end of the acknowledgement cue (at most 300 ms).
        await this.waitForCue();
        if (reply.failed || reply.cancelled || !this.live.has(reply.utterance)) return;
      }
      await this.io.local!.speak(seq === 0 ? { utterance: reply.utterance, seq, text, textTs } : { utterance: reply.utterance, seq, text, join, textTs });
    }).catch(error => this.abortReply(reply, error));
  }

  /** No more sentences for the current reply: tell the engine so it can report the end of speech. */
  private closeReply() {
    const reply = this.reply;
    this.reply = null;
    if (reply?.started) this.finishReply(reply);
  }
  private finishReply(reply: LocalReply) {
    reply.tail = reply.tail.then(() => { if (!reply.failed && this.live.has(reply.utterance)) return this.io.local!.finish(reply.utterance); }).catch(error => this.abortReply(reply, error));
  }

  private abortReply(reply: LocalReply, error: unknown) {
    if (reply.failed) return;
    reply.failed = true;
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
      if (!this.io.duplex) await this.listen(false, "speak_aloud");
      await this.io.speak(text);
    } catch (error) {
      this.fail("Could not read the reply aloud", error);
      this.finishSpeaking();
    }
  }

  /** `tts_end`: the voice finished by itself, so the mic re-opens after `MIC_REOPEN_DELAY_MS`. Anything else (interruption, failure) re-opens it at once. */
  private finishSpeaking(why: "tts_end" | "interrupted" | "finish_speaking" = "finish_speaking") {
    this.live.clear();
    this.playing = undefined;
    if (!this.s.speaking) return;
    this.lastTtsEndAt = Date.now();
    this.set({ speaking: false, spokenMessageId: undefined });
    this.cancelReopen();
    if (!this.s.active || this.s.muted || this.io.duplex) return;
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
  private listen(on: boolean, reason: string): Promise<void> {
    voiceLog("voice_listening", { on, reason, speaking: this.s.speaking, muted: this.s.muted, replyUtterance: this.reply?.utterance ?? null });
    return this.io.setListening(on);
  }
}

let remoteHandler: (event: CallEvent) => void = () => {};
const remote = remoteSpeech(desktopSpeechConnection, e => remoteHandler(e));
export const tauriCallIo: CallIo = {
  duplex: true,
  start: () => { tauriCallIo.duplex = true; return invoke("voice_call_start", {}); },
  stop: () => invoke("voice_call_stop"),
  setListening: listening => invoke("voice_call_set_listening", { listening }),
  speak: async text => { if (!await remote.speak(text)) await invoke("voice_speak", { text }); },
  stopSpeaking: async () => { remote.stop(); await invoke("voice_stop_speaking"); },
  local: tauriLocalSpeech,
  async listen(handler) {
    remoteHandler = handler;
    const offs = await Promise.all([
      listen<{ level: number }>("voice-call://level", e => handler({ type: "level", level: e.payload.level })),
      listen<{ state: EngineState; error?: string }>("voice-call://state", e => handler({ type: "state", state: e.payload.state, error: e.payload.error })),
      listen<{ reason?: string }>("voice-call://skipped", e => handler({ type: "notice", kind: "skipped", reason: e.payload?.reason })),
      listen("voice-call://notice", () => handler({ type: "notice", kind: "forced_cut" })),
      // No echo cancellation: the mic must close while Freddy speaks, so the call stops being duplex.
      listen<{ message?: string }>("voice-call://half-duplex", e => { tauriCallIo.duplex = false; handler({ type: "notice", kind: "half_duplex", message: e.payload?.message }); }),
      listen("voice-call://speech-start", () => handler({ type: "speech-start" })),
      listen<{ text: string }>("voice-call://segment", e => handler({ type: "segment", text: e.payload.text })),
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

export function useVoiceCall({ threadId, enabled, thread, view, io = tauriCallIo, prefs, onSegment }: { threadId: string; enabled: boolean; thread: CallThread; view: ThreadView; io?: CallIo; prefs?: CallPrefs; onSegment?: SegmentInterceptor }) {
  const latest = useRef({ id: threadId, thread });
  // Keep each call attached to its original pane even during navigation renders.
  if (latest.current.id !== threadId) latest.current = { id: threadId, thread };
  else latest.current.thread = thread;
  const interceptor = useRef(onSegment);
  interceptor.current = onSegment;
  const controller = useRef<VoiceCallController | null>(null);
  const subscribe = (fn: () => void) => controller.current ? controller.current.subscribe(fn) : () => {};
  const snapshot = useSyncExternalStore(subscribe, () => controller.current?.getSnapshot() ?? null);
  const active = useSyncExternalStore(subscribeActive, () => activeThread);
  // Local voice (on-device spoken replies) is the only thing that can turn speech on; the status is kept fresh by the store.
  const speech = useSpeechOutput();
  const satellite = speech?.kind === "satellite" ? speech : null;
  const localSnapshot = useLocalVoice(!!io.local && !satellite);

  // The pane unmounts when the user leaves the thread: that ends the call.
  useEffect(() => () => {
    if (controller.current && activeThread === threadId) { void controller.current.end(); controller.current = null; setActiveThread(null); }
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
      const c = satellite
        ? new VoiceCallController({ ...io, speech: satellite }, () => binding.thread, { ...base, speak: loadSatelliteSpeak(), local: true }, SEND_DELAY_MS, () => interceptor.current, threadId)
        : new VoiceCallController(io, () => binding.thread, { ...base, speak: base.speak || local, local }, SEND_DELAY_MS, () => interceptor.current, threadId);
      controller.current = c;
      setActiveThread(threadId);
      c.observeThread(view);
      void c.begin();
    },
    end() {
      const c = controller.current;
      setActiveThread(null);
      void c?.end();
    },
  };
}
