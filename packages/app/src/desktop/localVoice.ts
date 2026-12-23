/** Opt-in on-device spoken replies ("Local voice"): shared status store, the speech IO the call controller drives, and the Tauri binding.
 * Desktop only: on the phone companion / web the commands do not exist and the store reports `available: false` without throwing. */
import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { SpeechEvent, SpeechJoin, SpeechOutput } from "../conversation/speechOutput";
import { voiceLog } from "../conversation/voiceLog";

export type LocalVoiceInfo = { id: string; name: string; attribution: string };
export type LocalVoiceStatus = {
  enabled: boolean;
  setup: "missing" | "installing" | "ready" | "failed";
  setupStep: string | null;
  setupError: string | null;
  voice: LocalVoiceInfo | null;
  voices: LocalVoiceInfo[];
  engine: "stopped" | "loading" | "ready" | "error";
  engineError: string | null;
};
/** `voice-local://played`: the host helper's per-chunk playback report. */
export type LocalPlayed = { utterance: string; seq: number; gapBeforeMs?: number; underrun?: boolean; underrunMs?: number; textToAudioMs?: number; [key: string]: unknown };
export const logPlayed = (p: LocalPlayed) => voiceLog("voice_played", { utterance: p.utterance, seq: p.seq, gapBeforeMs: p.gapBeforeMs, underrun: p.underrun, underrunMs: p.underrunMs, textToAudioMs: p.textToAudioMs });
export type LocalNotice = { level: "error" | "warn"; code: string; message: string };
export type LocalVoiceImport = { wavPath: string; transcript: string; name: string; attribution: string };
export type LocalSentence = { utterance: string; seq: number; text: string; join?: SpeechJoin; textTs?: number };
/** The exact `voice_local_speak` arguments: `join` / `textTs` only when known. */
export const speakArgs = ({ utterance, seq, text, join, textTs }: LocalSentence) => ({ utterance, seq, text, ...(join ? { join } : {}), ...(textTs !== undefined ? { textTs } : {}) });

/** What the call controller needs from the local engine. */
export type LocalSpeechIo = {
  status(): Promise<LocalVoiceStatus>;
  warm(): Promise<void>;
  speak(sentence: LocalSentence): Promise<void>;
  /** Optional (satellite speech only): hold playback of `utterance` until `until` settles true; synthesis may start at once. */
  holdPlayback?(utterance: string, until: Promise<boolean>): void;
  finish(utterance: string): Promise<void>;
  stop(utterance?: string): Promise<void>;
  release(): Promise<void>;
};
export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
export type Listen = <T>(event: string, handler: (event: { payload: T }) => void) => Promise<() => void>;

export const tauriLocalSpeech: LocalSpeechIo = {
  status: () => invoke<LocalVoiceStatus>("voice_local_status"),
  warm: () => invoke<void>("voice_local_warm"),
  speak: sentence => invoke<void>("voice_local_speak", speakArgs(sentence)),
  finish: utterance => invoke<void>("voice_local_finish", { utterance }),
  stop: utterance => invoke<void>("voice_local_stop", utterance ? { utterance } : undefined),
  release: () => invoke<void>("voice_local_release"),
};

export const TEST_SENTENCE = "Hello, this is the voice Freddai will use.";
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
/** A rejected status call that means "this build has no local voice" rather than a real failure. */
const MISSING_COMMAND = /not found|unknown command|not allowed|__TAURI|not a function|undefined/i;
const isStatus = (v: unknown): v is LocalVoiceStatus => !!v && typeof v === "object" && typeof (v as LocalVoiceStatus).enabled === "boolean" && typeof (v as LocalVoiceStatus).setup === "string";

export type LocalVoiceSnapshot = {
  status: LocalVoiceStatus | null;
  /** null until the first status answer; false on phone/web builds (no local voice commands). */
  available: boolean | null;
  /** Last failed settings action or status read; cleared by the next success. */
  error: string | null;
  /** Latest `voice-local://notice` of level error (engine failed during a call or test). */
  notice: LocalNotice | null;
  busy: boolean;
};

export function createLocalVoice(call: Invoke = invoke as Invoke, on: Listen = listen as unknown as Listen) {
  let snap: LocalVoiceSnapshot = { status: null, available: null, error: null, notice: null, busy: false };
  const listeners = new Set<() => void>();
  let started = false;
  const set = (patch: Partial<LocalVoiceSnapshot>) => { snap = { ...snap, ...patch }; listeners.forEach(l => l()); };
  const apply = (status: LocalVoiceStatus) => set({ status, available: true, error: null });

  async function refresh() {
    try {
      const next = await call<unknown>("voice_local_status");
      if (isStatus(next)) apply(next);
      else set({ available: false });
    } catch (e) {
      if (MISSING_COMMAND.test(message(e))) { set({ available: false }); return; }
      console.error("[voice-local] voice_local_status", e);
      set({ available: snap.available ?? true, error: message(e) });
    }
  }
  /** Runs one settings command; errors stay visible until the next success. */
  async function act(command: string, args?: Record<string, unknown>): Promise<boolean> {
    set({ busy: true });
    try {
      await (args ? call<unknown>(command, args) : call<unknown>(command));
      set({ error: null });
      await refresh();
      return true;
    } catch (e) {
      console.error("[voice-local]", command, e);
      set({ error: message(e) });
      await refresh().catch(() => {});
      set({ error: message(e) });
      return false;
    } finally { set({ busy: false }); }
  }
  async function start() {
    if (started) return refresh();
    started = true;
    const subscribe = async <T,>(event: string, handler: (payload: T) => void) => {
      try { await on<T>(event, e => handler(e.payload)); } catch (e) { console.warn("[voice-local] listen failed", event, e); }
    };
    await Promise.all([
      subscribe<LocalVoiceStatus>("voice-local://status", s => { if (isStatus(s)) apply(s); }),
      subscribe<LocalNotice>("voice-local://notice", n => {
        console.warn("[voice-local] notice", n?.level, n?.code, n?.message);
        if (n?.level === "error") set({ notice: n });
      }),
    ]);
    await refresh();
  }
  return {
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    getSnapshot: () => snap,
    start, refresh,
    clearNotice() { set({ notice: null }); },
    setEnabled: (enabled: boolean) => act("voice_local_set_enabled", { enabled }),
    setup: () => act("voice_local_setup"),
    importVoice: (voice: LocalVoiceImport) => act("voice_local_import_voice", { ...voice }),
    selectVoice: (id: string) => act("voice_local_select_voice", { id }),
  };
}
export type LocalVoiceStore = ReturnType<typeof createLocalVoice>;

export const localVoice = createLocalVoice();
/** Subscribes to the store; `active` false (phone/web or a call IO without local speech) never touches the backend. */
export function useLocalVoice(active = true, store: LocalVoiceStore = localVoice): LocalVoiceSnapshot {
  useEffect(() => { if (active) void store.start(); }, [active, store]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/** What the call controller sees of a satellite `SpeechOutput`: always set up, the output owns fallbacks. */
export function localIoFromSpeech(output: SpeechOutput): LocalSpeechIo {
  return {
    status: async () => ({ enabled: true, setup: "ready", setupStep: null, setupError: null, voice: { id: output.kind, name: "Mac voice", attribution: "" }, voices: [], engine: "ready", engineError: null }),
    warm: () => output.warm(),
    speak: ({ utterance, seq, text, join, textTs }) => join || textTs !== undefined ? output.speak(utterance, seq, text, { ...(join ? { join } : {}), ...(textTs !== undefined ? { textTs } : {}) }) : output.speak(utterance, seq, text),
    ...(output.holdPlayback ? { holdPlayback: (utterance: string, until: Promise<boolean>) => output.holdPlayback!(utterance, until) } : {}),
    finish: utterance => output.finish(utterance),
    stop: () => output.stop(),
    release: () => output.release(),
  };
}

/**
 * Host Mac speech: the local voice helper plays on this Mac's speakers. No fallback to any other voice; a failure is a `notice` error
 * followed by `end`. Events come from `voice-tts://start|end` and `voice-local://notice|status`.
 */
export function createHostSpeech(call: Invoke = invoke as Invoke, on: Listen = listen as unknown as Listen): SpeechOutput {
  const listeners = new Set<(event: SpeechEvent) => void>();
  const emit = (event: SpeechEvent) => listeners.forEach(l => { try { l(event); } catch (e) { console.error("[voice-local] listener failed", e); } });
  let utterance = "";
  let interrupted = false;
  let loading = false;
  let wiring: Promise<void> | null = null;
  const wire = () => wiring ??= (async () => {
    const sub = async <T,>(event: string, handler: (payload: T) => void) => {
      try { await on<T>(event, e => handler(e.payload)); } catch (e) { console.warn("[voice-local] listen failed", event, e); }
    };
    await Promise.all([
      sub("voice-tts://start", () => { loading = false; emit({ type: "start", utterance }); }),
      sub<LocalPlayed>("voice-local://played", p => { if (p) logPlayed(p); }),
      sub("voice-tts://end", () => { loading = false; emit({ type: "end", utterance, interrupted }); }),
      sub<LocalNotice>("voice-local://notice", n => { if (n) emit({ type: "notice", level: n.level, code: n.code, message: n.message }); }),
      sub<LocalVoiceStatus>("voice-local://status", s => {
        if (isStatus(s) && s.engine === "loading" && !loading) { loading = true; emit({ type: "loading", utterance }); }
        else if (isStatus(s) && s.engine !== "loading") loading = false;
      }),
    ]);
  })();
  const fail = (where: string, error: unknown) => {
    console.error("[voice-local]", where, error);
    emit({ type: "notice", level: "error", code: "local_voice_failed", message: `Local voice: ${message(error)}` });
    emit({ type: "end", utterance, interrupted: false });
    call("voice_local_stop").catch(e => console.warn("[voice-local] stop after failure failed", e));
  };
  return {
    kind: "host",
    async speak(id, seq, text, opts) {
      await wire();
      if (id !== utterance) { utterance = id; interrupted = false; }
      try { await call<void>("voice_local_speak", speakArgs({ utterance: id, seq, text, join: opts?.join, textTs: opts?.textTs })); }
      catch (e) { fail("speak", e); throw e instanceof Error ? e : new Error(String(e)); }
    },
    async finish(id) {
      await wire();
      try { await call<void>("voice_local_finish", { utterance: id }); }
      catch (e) { fail("finish", e); throw e instanceof Error ? e : new Error(String(e)); }
    },
    async stop() { interrupted = true; await call<void>("voice_local_stop"); },
    async warm() { await wire(); await call<void>("voice_local_warm"); },
    async release() { await call<void>("voice_local_release"); },
    subscribe(listener) { listeners.add(listener); void wire(); return () => { listeners.delete(listener); }; },
  };
}
