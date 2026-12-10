import type { SpeakOptions, SpeechEvent, SpeechJoin, SpeechOutput } from "./speechOutput";
import { voiceLog } from "./voiceLog";
import type { DeviceVoice } from "./deviceVoice";

/**
 * Speech output for satellites (iPhone, iPad, Android, satellite Mac). The host Mac synthesises each sentence
 * (`local_speech` / `voice_local_remote`) and this device plays the returned WAV through ONE `HTMLAudioElement`
 * (WebAudio would be muted by the iOS silent switch). When the host voice is unavailable, or anything fails
 * before a sentence was heard, the rest of the utterance is spoken by the device's own voice and a `device_voice`
 * notice says so. Never silent: if even the device voice fails the user gets a `no_voice_output` error notice.
 */
export type LocalSpeechOperation = "status" | "warm" | "synthesize" | "release";
export type LocalSpeechStatus = { available: boolean; reason: "disabled" | "not_set_up" | "no_voice" | null; voice: { id: string; name: string; attribution: string } | null };
export type LocalSpeechAudio = { audio: string; mime: string; audioMs?: number; genMs?: number };
/** One request to the host Mac. `synthesize` carries one sentence in `input.text`. */
export type LocalSpeechRequest = (operation: LocalSpeechOperation, input?: { text?: string }) => Promise<unknown>;

/** Pause before a chunk, by the kind of boundary before it. The host returns audio already trimmed at both ends, so this is the whole pause. */
export const JOIN_GAP_MS: Record<SpeechJoin, number> = { clause: 75, sentence: 300, item: 450, paragraph: 500 };
export const DEFAULT_JOIN: SpeechJoin = "sentence";
export const MAX_AHEAD = 2;

type Item = {
  text: string; seq: number; state: "queued" | "requesting" | "ready" | "playing" | "played"; blob?: Blob;
  join: SpeechJoin; textTs?: number; queuedAt: number;
  requestMs?: number; genMs?: number; audioMs?: number; playStart?: number; gapBeforeMs?: number;
};
type Utterance = {
  id: string; items: Item[]; finished: boolean; started: boolean; cancelled: boolean;
  /** Sentences from this index on are spoken by the device voice (Infinity until the host voice is known to work). */
  deviceFrom: number; statusKnown: boolean; noticed: boolean;
  nextRequest: number; nextPlay: number; busy: boolean; ended: boolean;
  /** performance.now()-style epoch ms when the previous chunk finished playing. */
  lastEnd: number;
};

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const REASONS: Record<string, string> = {
  disabled: "local voice is off on your Mac",
  not_set_up: "local voice isn't set up on your Mac",
  no_voice: "local voice isn't set up on your Mac",
};
const SYNTH_FAILED = "your Mac couldn't make the audio";
const BLOCKED = "this device blocked audio playback";
const codeOf = (text: string) => /local_voice:([a-z_]+)/.exec(text)?.[1] ?? null;
/** Plain-words reason for a failed host request; the code is logged separately. */
export function reasonForError(error: unknown): { code: string | null; reason: string } {
  const code = codeOf(message(error));
  return { code, reason: (code && REASONS[code]) || SYNTH_FAILED };
}

function decodeWav(base64: string): Blob {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: "audio/wav" });
}

export type SatelliteSpeechOptions = {
  request: LocalSpeechRequest;
  deviceVoice: DeviceVoice;
  /** Test seam: a flat pause that replaces the per-join pauses. */
  gapMs?: number;
  /** Test seam: how the single audio element is made. */
  createAudio?: () => HTMLAudioElement;
};

export function createSatelliteSpeech({ request, deviceVoice, gapMs, createAudio = () => new Audio() }: SatelliteSpeechOptions): SpeechOutput {
  const listeners = new Set<(event: SpeechEvent) => void>();
  const emit = (event: SpeechEvent) => listeners.forEach(l => { try { l(event); } catch (e) { console.error("speech.listener_failed", e); } });
  let current: Utterance | null = null;
  let audio: HTMLAudioElement | null = null;
  let objectUrl: string | null = null;
  let hostAvailable = false;
  let gapTimer: ReturnType<typeof setTimeout> | null = null;
  let abortPlayback: ((why: "stopped") => void) | null = null;
  /** Utterances that were stopped: sentences still queued by the caller must not restart them. */
  const stopped = new Set<string>();

  const element = () => audio ??= createAudio();
  const revoke = () => { if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch { /* already gone */ } objectUrl = null; } };
  const silenceAudio = () => {
    if (audio) { try { audio.pause(); audio.onplaying = audio.onended = audio.onerror = null; audio.removeAttribute("src"); } catch (e) { console.warn("speech.audio_stop_failed", e); } }
    revoke();
  };
  const warn = (code: string, detail: Record<string, unknown>) => console.warn(JSON.stringify({ event: "satellite_speech", code, ...detail }));

  function notice(u: Utterance, code: string, level: "info" | "error", text: string, detail: Record<string, unknown> = {}) {
    warn(code, { utterance: u.id, message: text, ...detail });
    emit({ type: "notice", level, code, message: text });
  }
  function finishUtterance(u: Utterance, interrupted: boolean) {
    if (u.ended) return;
    u.ended = true;
    if (current === u) current = null;
    emit({ type: "end", utterance: u.id, interrupted });
  }
  function useDeviceVoice(u: Utterance, from: number, reason: string, code: string | null) {
    if (u.deviceFrom <= from) return;
    u.deviceFrom = from;
    if (!u.noticed) {
      u.noticed = true;
      notice(u, "device_voice", "info", `Using device voice: ${reason}`, { reasonCode: code, fromSentence: from });
    }
  }
  function begin(u: Utterance) {
    if (!u.started) { u.started = true; emit({ type: "start", utterance: u.id }); }
  }

  async function checkStatus(u: Utterance) {
    if (hostAvailable) { u.statusKnown = true; step(u); return; }
    try {
      const status = await request("status") as LocalSpeechStatus;
      if (u.cancelled) return;
      if (status?.available) { hostAvailable = true; u.deviceFrom = Infinity; }
      else useDeviceVoice(u, 0, REASONS[status?.reason ?? ""] ?? SYNTH_FAILED, status?.reason ?? null);
    } catch (e) {
      if (u.cancelled) return;
      const { code, reason } = reasonForError(e);
      useDeviceVoice(u, 0, reason, code ?? "status_failed");
    }
    u.statusKnown = true;
    step(u);
  }

  async function synthesize(u: Utterance, index: number) {
    const item = u.items[index];
    item.state = "requesting";
    const requestedAt = Date.now();
    try {
      const result = await request("synthesize", { text: item.text }) as LocalSpeechAudio;
      if (u.cancelled || u.ended) return;
      item.requestMs = Date.now() - requestedAt; item.audioMs = result?.audioMs; item.genMs = result?.genMs;
      if (!result?.audio || typeof result.audio !== "string") throw new Error("local_voice:synth_failed: the host returned no audio");
      item.blob = decodeWav(result.audio);
      item.state = "ready";
    } catch (e) {
      if (u.cancelled || u.ended) return;
      const { code, reason } = reasonForError(e);
      hostAvailable = false; // look again next time
      warn("synthesize_failed", { utterance: u.id, seq: item.seq, error: message(e) });
      useDeviceVoice(u, index, reason, code);
    }
    step(u);
  }

  function playAudio(u: Utterance, item: Item): Promise<"ended" | "blocked" | "error" | "stopped"> {
    const el = element();
    revoke();
    objectUrl = URL.createObjectURL(item.blob!);
    return new Promise(resolve => {
      let done = false;
      const settle = (result: "ended" | "blocked" | "error" | "stopped") => { if (done) return; done = true; abortPlayback = null; resolve(result); };
      abortPlayback = settle;
      el.onplaying = () => {
        if (u.cancelled) return;
        item.playStart = Date.now();
        if (item.seq > 0 && u.lastEnd) item.gapBeforeMs = item.playStart - u.lastEnd;
        begin(u);
      };
      el.onended = () => settle("ended");
      el.onerror = () => settle("error");
      el.src = objectUrl!;
      Promise.resolve(el.play()).catch(e => { warn("play_rejected", { utterance: u.id, error: message(e) }); settle("blocked"); });
    });
  }

  async function playItem(u: Utterance, index: number) {
    const item = u.items[index];
    u.busy = true;
    if (index >= u.deviceFrom) {
      begin(u);
      try { await deviceVoice.speak(item.text); }
      catch (e) {
        if (u.cancelled) return;
        notice(u, "no_voice_output", "error", `No voice output: ${message(e)}`, { error: message(e) });
        finishUtterance(u, false);
        return;
      }
      if (u.cancelled) return;
      item.state = "played"; u.nextPlay = index + 1; u.busy = false;
      step(u);
      return;
    }
    if (index > 0) {
      await new Promise<void>(resolve => { gapTimer = setTimeout(() => { gapTimer = null; resolve(); }, gapMs ?? JOIN_GAP_MS[item.join]); });
      if (u.cancelled) return;
    }
    item.state = "playing";
    step(u); // the playing sentence is no longer "ahead": top the prefetch back up
    const result = await playAudio(u, item);
    if (u.cancelled || result === "stopped") return;
    silenceAudio();
    if (result !== "ended") {
      // Not heard: speak this sentence and the rest with the device voice.
      useDeviceVoice(u, index, result === "blocked" ? BLOCKED : SYNTH_FAILED, result === "blocked" ? "play_blocked" : "play_error");
      u.busy = false;
      step(u);
      return;
    }
    const endedAt = Date.now();
    u.lastEnd = endedAt;
    voiceLog("voice_satellite_chunk", {
      utterance: u.id, seq: item.seq, chars: item.text.length, join: item.join,
      requestMs: item.requestMs, genMs: item.genMs, audioMs: item.audioMs,
      gapBeforeMs: item.gapBeforeMs, plannedGapMs: item.seq > 0 ? gapMs ?? JOIN_GAP_MS[item.join] : 0,
      textToPlayMs: item.textTs !== undefined && item.playStart !== undefined ? item.playStart - item.textTs : undefined,
      playStart: item.playStart, playEnd: endedAt,
    });
    item.state = "played"; item.blob = undefined; u.nextPlay = index + 1; u.busy = false;
    step(u);
  }

  function step(u: Utterance) {
    if (u.cancelled || u.ended || current !== u) return;
    if (u.statusKnown) {
      let ahead = u.items.filter((it, i) => i >= u.nextPlay && (it.state === "requesting" || it.state === "ready")).length;
      while (ahead < MAX_AHEAD && u.nextRequest < u.items.length && u.nextRequest < u.deviceFrom) {
        const index = u.nextRequest++;
        if (u.items[index].state === "queued") { ahead++; void synthesize(u, index); }
      }
    }
    if (u.busy) return;
    const index = u.nextPlay;
    const item = u.items[index];
    if (!item) { if (u.finished && u.statusKnown) finishUtterance(u, false); return; }
    if (index >= u.deviceFrom || (u.statusKnown && item.state === "ready")) void playItem(u, index);
  }

  function cancel(u: Utterance | null, interrupted = true) {
    if (!u || u.cancelled) return;
    u.cancelled = true;
    stopped.add(u.id);
    if (stopped.size > 64) stopped.delete(stopped.values().next().value as string);
    if (gapTimer) { clearTimeout(gapTimer); gapTimer = null; }
    abortPlayback?.("stopped");
    silenceAudio();
    deviceVoice.stop();
    for (const item of u.items) item.blob = undefined;
    if (!u.ended) {
      u.ended = true;
      if (current === u) current = null;
      emit({ type: "end", utterance: u.id, interrupted });
    }
  }

  return {
    kind: "satellite",
    async speak(utterance, seq, text, opts?: SpeakOptions) {
      const clean = text.trim();
      if (!clean || stopped.has(utterance)) return;
      if (current && current.id !== utterance) cancel(current);
      let u = current;
      if (!u || u.id !== utterance) {
        u = current = { id: utterance, items: [], finished: false, started: false, cancelled: false, deviceFrom: Infinity, statusKnown: false, noticed: false, nextRequest: 0, nextPlay: 0, busy: false, ended: false, lastEnd: 0 };
        emit({ type: "loading", utterance });
        void checkStatus(u);
      }
      u.items.push({ text: clean, seq, state: "queued", join: opts?.join ?? DEFAULT_JOIN, textTs: opts?.textTs, queuedAt: Date.now() });
      step(u);
    },
    async finish(utterance) {
      const u = current;
      if (!u || u.id !== utterance) return;
      u.finished = true;
      step(u);
    },
    async stop() {
      const u = current;
      cancel(u);
      if (!u) { silenceAudio(); deviceVoice.stop(); }
    },
    async warm() {
      try { await request("warm"); return; }
      catch (e) {
        const { code, reason } = reasonForError(e);
        warn("warm_failed", { error: message(e), code });
        try {
          const status = await request("status") as LocalSpeechStatus;
          if (status?.available) { emit({ type: "notice", level: "warn", code: "warm_failed", message: `Voice warm-up failed: ${message(e)}` }); return; }
          emit({ type: "notice", level: "info", code: "device_voice", message: `Using device voice: ${REASONS[status?.reason ?? ""] ?? reason}` });
        } catch {
          emit({ type: "notice", level: "info", code: "device_voice", message: `Using device voice: ${reason}` });
        }
      }
    },
    async release() {
      try { await request("release"); } catch (e) { warn("release_failed", { error: message(e) }); }
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
