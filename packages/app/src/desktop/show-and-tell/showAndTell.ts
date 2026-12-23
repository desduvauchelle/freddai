/** Show and tell client store: one source of truth for the active walk, wrapping the Rust commands and the two events.
 * Rust owns the pipeline; this module only issues commands and mirrors `show-and-tell://state`. */
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { PermissionMode } from "../types";
import { isMacOS } from "../../connectors-client";

export type ShowAndTellPhase = "selecting" | "recording" | "stopped" | "transcribing" | "analyzing" | "framing" | "launching" | "done" | "cancelled" | "error";
/** "screen": record an entire display. "zone": drag a region of the screen (a plain click = whole display). "app": click an app window to record just it. */
export type ShowAndTellMode = "screen" | "zone" | "app";
/** Capture is macOS-only (the Rust module is cfg(target_os = "macos")): every Show and Tell entry point gates on this. */
export const canShowAndTell = (native: boolean | undefined): boolean => !!native && isMacOS();
/** What was recorded. `kind` is absent for walks made before window mode (= region). */
export type ShowAndTellRegion = { x: number; y: number; width: number; height: number; scale: number; kind?: "region" | "window" | "screen"; window_id?: number; bundle_id?: string; app_name?: string; title?: string };
export type ShowAndTellOrigin = { project?: string; thread?: string };
export type ShowAndTellSplit = "single" | "per_item";
export type ShowAndTellSendOpts = { project: string; account: string; model?: string | null; effort?: string | null; speed?: string | null; permission_mode: PermissionMode; reply_to_thread?: string | null; /** "per_item" starts one thread per bug; ignored by Rust when replying in a thread. */ split?: ShowAndTellSplit };
export type ShowAndTellStateEvent = {
  id: string; phase: ShowAndTellPhase; region?: ShowAndTellRegion; elapsed_s?: number; level?: number; session_id?: string; session_ids?: string[]; /** `launching` progress when starting one thread per bug. */ launched?: number; total?: number; error?: string; transcript?: string; reason?: string;
};
/** Rust sends `started_at` in epoch SECONDS (`now_s()`), `duration_s` in seconds. */
export type ShowAndTellOrphan = { id: string; started_at: number; duration_s: number };
/** Epoch milliseconds for a `Date`; Rust's `started_at` is seconds, JS dates need ms. */
export function orphanStartedAtMs(orphan: Pick<ShowAndTellOrphan, "started_at">): number { return orphan.started_at * 1000; }
export type ShowAndTellSettings = { shortcut: string; enabled: boolean; last_split?: ShowAndTellSplit; /** Rust saves it on every start; the hotkey reuses it. */ last_mode?: ShowAndTellMode };
/** What `show_and_tell_settings_get` returns: `error` is set when the saved shortcut could not be registered at startup. */
export type ShowAndTellSettingsView = ShowAndTellSettings & { error?: string };
export type ShowAndTell = {
  id: string; phase: ShowAndTellPhase; region?: ShowAndTellRegion; /** Target mode chosen at start (drives the selecting hint). */ mode?: ShowAndTellMode;
  /** Last elapsed seconds reported by Rust (or the final duration once stopped). */
  elapsed: number;
  /** Epoch ms when recording began; the pill derives a live clock from it. */
  startedAt: number | null;
  level: number; error?: string; transcript?: string; /** Set when the recorder stopped itself (30-minute limit). */ notice?: string; sessionId?: string; sessionIds?: string[]; launched?: number; total?: number; origin?: ShowAndTellOrigin;
  /** Options used by the last send, so the error card can resend the transcript with the same choices. */
  sendOpts?: ShowAndTellSendOpts;
  /** True for a walk reopened from a crash (no live recording). */
  orphan?: boolean;
  /** Set from the moment Stop is clicked until Rust answers (the recorder can take seconds to finalise). */
  stopping?: boolean;
};
/** `walk` is the foreground capture only (selecting / recording / stopped = send sheet open). `jobs` (oldest first) are sent walks in pipeline phases, plus done and error until dismissed. */
export type ShowAndTellSnapshot = { walk: ShowAndTell | null; jobs: ShowAndTell[]; orphans: ShowAndTellOrphan[]; startError: string | null; /** Set when the floating pill window could not be created or reported an error. */ pillError: string | null };
export type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
export type Listen = (event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>;

export const DEFAULT_SHORTCUT = "CommandOrControl+Shift+R";
export const PIPELINE_PHASES: ShowAndTellPhase[] = ["transcribing", "analyzing", "framing", "launching"];
export const isPipelinePhase = (phase: ShowAndTellPhase) => PIPELINE_PHASES.includes(phase);
/** Phases that belong in `jobs`: the pipeline, plus its two outcomes. */
export const isJobPhase = (phase: ShowAndTellPhase) => isPipelinePhase(phase) || phase === "done" || phase === "error";
export const isShowAndTellMode = (v: unknown): v is ShowAndTellMode => v === "screen" || v === "zone" || v === "app";
/** "App: Safari — Inbox", "Entire screen" or "Zone 1280×720". */
export function targetLabel(region: ShowAndTellRegion): string {
  if (region.kind === "window") {
    const app = region.app_name || "App window";
    return `App: ${region.title ? `${app} — ${region.title}` : app}`;
  }
  if (region.kind === "screen") return "Entire screen";
  return `Zone ${Math.round(region.width)}×${Math.round(region.height)}`;
}
export const PHASE_LABELS: Record<string, string> = { transcribing: "Transcribing", analyzing: "Analyzing", framing: "Grabbing frames", launching: "Starting thread" };

export type PermissionProblem = { kind: "screen-recording" | "microphone"; hint: string };
/** Rust prefixes permission failures with `screen-recording-permission` or `microphone-permission` followed by a hint. */
export function permissionProblem(error: string | null): PermissionProblem | null {
  if (!error) return null;
  const match = /^(screen-recording|microphone)-permission:?\s*(.*)$/s.exec(error.trim());
  return match ? { kind: match[1] as PermissionProblem["kind"], hint: match[2].trim() } : null;
}
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
export function elapsedSeconds(walk: Pick<ShowAndTell, "startedAt" | "elapsed" | "phase">, now: number): number {
  return walk.phase === "recording" && walk.startedAt ? Math.max(walk.elapsed, (now - walk.startedAt) / 1000) : walk.elapsed;
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createShowAndTell(call: Invoke = invoke as Invoke, subscribe: Listen = listen as unknown as Listen, now: () => number = Date.now) {
  let snap: ShowAndTellSnapshot = { walk: null, jobs: [], orphans: [], startError: null, pillError: null };
  const listeners = new Set<() => void>();
  let pendingOrigin: ShowAndTellOrigin | undefined, pendingMode: ShowAndTellMode | undefined, starting = false;
  /** Seeded from settings by the host; updated on every start. The hotkey uses it. */
  let lastMode: ShowAndTellMode = "zone";
  /** Walks the user cancelled: late events (level ticks) for them must not resurrect a walk. */
  const discarded = new Set<string>();
  function set(patch: Partial<ShowAndTellSnapshot>) { snap = { ...snap, ...patch }; listeners.forEach(l => l()); }
  /** Reads the foreground id fresh (TS narrows `snap.walk` across awaits otherwise). */
  const fgId = () => snap.walk?.id;
  function patchWalk(patch: Partial<ShowAndTell>) { if (snap.walk) set({ walk: { ...snap.walk, ...patch } }); }
  function patchJob(id: string, patch: Partial<ShowAndTell>) { if (snap.jobs.some(j => j.id === id)) set({ jobs: snap.jobs.map(j => (j.id === id ? { ...j, ...patch } : j)) }); }
  /** Moves the foreground walk (if it has this id) into `jobs`, applying `patch`, so a new recording can start. */
  function moveToJobs(id: string, patch: Partial<ShowAndTell>) {
    const w = snap.walk; if (!w || w.id !== id) return;
    set({ walk: null, jobs: [...snap.jobs, { ...w, ...patch }] });
  }
  const fail = (what: string, e: unknown) => { console.error(`[show-and-tell] ${what}`, e); return message(e); };

  /** Applies one `show-and-tell://state` event. Exposed for tests; the listener calls it. */
  function applyState(ev: ShowAndTellStateEvent) {
    // Startup events without a walk (shortcut registration failed) are a notice, never an active walk.
    if (!ev.id) { if (ev.phase === "error") set({ startError: ev.error || "Show and tell is unavailable." }); return; }
    if (discarded.has(ev.id)) return;
    const job = snap.jobs.find(j => j.id === ev.id);
    const fg = snap.walk && snap.walk.id === ev.id ? snap.walk : null;
    const cur = job ?? fg;
    if (ev.phase === "cancelled") {
      if (job) set({ jobs: snap.jobs.filter(j => j.id !== ev.id) });
      else if (fg) set({ walk: null });
      return;
    }
    // A late level tick must not pull a stopped or sending walk back to recording.
    if (cur && ev.phase === "recording" && cur.phase !== "recording" && cur.phase !== "selecting") return;
    // A job never goes back to a capture phase.
    if (job && !isJobPhase(ev.phase)) return;
    // Only one capture at a time: a capture event for an unknown id is dropped while another capture is in progress.
    if (!cur && !isJobPhase(ev.phase) && snap.walk) return;
    const base: ShowAndTell = cur ?? { id: ev.id, phase: ev.phase, elapsed: 0, startedAt: null, level: 0, origin: pendingOrigin, mode: pendingMode };
    const next: ShowAndTell = { ...base, phase: ev.phase };
    if (ev.region) next.region = ev.region;
    if (typeof ev.elapsed_s === "number") next.elapsed = ev.elapsed_s;
    if (typeof ev.level === "number") next.level = ev.level;
    if (ev.session_id) next.sessionId = ev.session_id;
    if (ev.session_ids?.length) next.sessionIds = ev.session_ids;
    if (typeof ev.launched === "number") next.launched = ev.launched;
    if (typeof ev.total === "number") next.total = ev.total;
    if (ev.transcript !== undefined) next.transcript = ev.transcript;
    if (ev.reason === "max-duration") next.notice = "Recording stopped at the 30-minute limit.";
    if (ev.reason === "capture-timeout") next.notice = "Capture took too long to stop. Your audio was saved; the video may be incomplete.";
    if (ev.reason === "writer-failed") next.notice = "The screen video could not be saved; only the audio was kept.";
    if (ev.phase === "error") next.error = ev.error || "The show and tell failed.";
    else if (ev.error) next.error = ev.error;
    if (ev.phase === "recording" && next.startedAt === null) next.startedAt = now() - next.elapsed * 1000;
    if (ev.phase === "stopped" && next.startedAt !== null && !(typeof ev.elapsed_s === "number")) next.elapsed = Math.max(next.elapsed, (now() - next.startedAt) / 1000);
    if (ev.phase === "stopped" || isPipelinePhase(ev.phase)) next.level = 0;
    if (job) set({ jobs: snap.jobs.map(j => (j.id === ev.id ? next : j)) });
    else if (isJobPhase(ev.phase)) set({ walk: fg ? null : snap.walk, jobs: [...snap.jobs, next] });
    else set({ walk: next });
  }

  async function start(origin?: ShowAndTellOrigin, mode: ShowAndTellMode = lastMode): Promise<boolean> {
    if (starting || snap.walk) return false;
    starting = true; pendingOrigin = origin; pendingMode = mode; lastMode = mode;
    set({ startError: null, pillError: null });
    try {
      // Rust persists `mode` as settings.last_mode.
      const { id, cancelled } = await call<{ id: string; cancelled?: boolean }>("show_and_tell_start", { origin: origin ?? null, mode });
      // Esc during region selection: no walk, no pill. The `cancelled` event usually cleared it already.
      if (cancelled) { discarded.add(id); if (fgId() === id) set({ walk: null }); return false; }
      // Events may have created the walk already; keep their phase, only ensure origin and id.
      if (snap.jobs.some(j => j.id === id)) return true;
      if (fgId() !== id) set({ walk: { id, phase: "selecting", elapsed: 0, startedAt: null, level: 0, origin, mode } });
      else patchWalk({ origin, mode });
      return true;
    } catch (e) {
      set({ walk: null, startError: fail("start failed", e) });
      return false;
    } finally { starting = false; pendingOrigin = undefined; pendingMode = undefined; }
  }
  async function stop() {
    const walk = snap.walk; if (!walk || walk.phase !== "recording") return;
    // A second click while the first is in flight would hit Rust with no active recording and turn into a bogus error.
    if (walk.stopping) { console.info("[show-and-tell] stop ignored: already stopping", walk.id); return; }
    const t0 = now();
    console.info("[show-and-tell] stop clicked", walk.id);
    patchWalk({ stopping: true });
    try {
      const r = await call<{ id: string; duration_s: number; region?: ShowAndTellRegion }>("show_and_tell_stop", { id: walk.id });
      console.info("[show-and-tell] stop result", walk.id, `${now() - t0}ms`, r);
      if (snap.walk?.id === walk.id && snap.walk.phase === "recording") patchWalk({ phase: "stopped", stopping: false, elapsed: r.duration_s, level: 0, region: r.region ?? snap.walk.region });
    } catch (e) {
      console.error("[show-and-tell] stop failed", walk.id, `${now() - t0}ms`);
      if (snap.walk?.id === walk.id) moveToJobs(walk.id, { phase: "error", stopping: false, error: `Stop failed: ${fail("stop failed", e)}` });
    }
  }
  /** Discards a walk wherever it is. Without an id it discards the foreground capture. */
  async function cancel(id?: string) {
    const walk = id ? (snap.walk?.id === id ? snap.walk : snap.jobs.find(j => j.id === id)) : snap.walk;
    if (!walk) return;
    set({ walk: snap.walk?.id === walk.id ? null : snap.walk, jobs: snap.jobs.filter(j => j.id !== walk.id) }); discarded.add(walk.id);
    try { await call<void>("show_and_tell_cancel", { id: walk.id }); } catch (e) { set({ startError: `Couldn't discard the recording: ${fail("cancel failed", e)}` }); }
    if (walk.orphan) void loadOrphans();
  }
  /** Sends the foreground walk: it moves into `jobs` at once, so the next recording can start while it processes. */
  async function send(opts: ShowAndTellSendOpts) {
    const walk = snap.walk; if (!walk) return;
    moveToJobs(walk.id, { sendOpts: opts, phase: "transcribing", error: undefined });
    try { await call<void>("show_and_tell_send", { id: walk.id, opts }); }
    catch (e) { patchJob(walk.id, { phase: "error", error: fail("send failed", e) }); }
  }
  async function sendTranscript(id: string, opts?: ShowAndTellSendOpts) {
    const job = snap.jobs.find(j => j.id === id); const base = opts ?? job?.sendOpts; if (!job || !base) return;
    // A raw transcript has no items to split, so it is always one thread.
    const used: ShowAndTellSendOpts = { ...base, split: "single" };
    patchJob(id, { sendOpts: used, phase: "launching", error: undefined });
    try { await call<void>("show_and_tell_send_transcript", { id, opts: used }); }
    catch (e) { patchJob(id, { phase: "error", error: fail("send transcript failed", e) }); }
  }
  /** Removes a done or error job. */
  function dismiss(id: string) {
    const job = snap.jobs.find(j => j.id === id);
    if (!job || (job.phase !== "done" && job.phase !== "error")) return;
    set({ jobs: snap.jobs.filter(j => j.id !== id) });
    // A recorder that died keeps its audio on disk as an unfinished walk: offer it right away.
    void loadOrphans();
  }
  function clearStartError() { set({ startError: null }); }
  function setPillError(error: string | null) { set({ pillError: error }); }
  async function loadOrphans() {
    try { const list = await call<ShowAndTellOrphan[]>("show_and_tell_orphans"); set({ orphans: Array.isArray(list) ? list : [] }); }
    catch (e) { console.error("[show-and-tell] orphans failed", e); }
  }
  function openOrphan(orphan: ShowAndTellOrphan) {
    if (snap.walk) return;
    set({ walk: { id: orphan.id, phase: "stopped", elapsed: orphan.duration_s, startedAt: null, level: 0, orphan: true }, orphans: snap.orphans.filter(o => o.id !== orphan.id) });
  }
  async function discardOrphan(id: string) {
    set({ orphans: snap.orphans.filter(o => o.id !== id) });
    try { await call<void>("show_and_tell_cancel", { id }); } catch (e) { set({ startError: `Couldn't discard the unfinished recording: ${fail("discard orphan failed", e)}` }); }
  }
  function setLastMode(mode: ShowAndTellMode) { lastMode = mode; }
  function getLastMode() { return lastMode; }
  /** Global shortcut (last used mode): start when idle, stop while recording, ignore while a capture is selecting or stopped (processing jobs never block a new one). */
  function onHotkey() {
    const w = snap.walk;
    if (!w) void start(undefined, lastMode);
    else if (w.phase === "recording") void stop();
  }
  /** Seeds a walk in another window (the recording pill) from its URL params. */
  function seed(walk: Pick<ShowAndTell, "id" | "startedAt"> & Partial<ShowAndTell>) {
    set({ walk: { phase: "recording", elapsed: 0, level: 0, ...walk } });
  }
  /** Subscribes to both events. Returns the unlisten function. */
  async function attach(options: { hotkey?: boolean } = {}): Promise<() => void> {
    const offs = [await subscribe("show-and-tell://state", e => applyState(e.payload as ShowAndTellStateEvent))];
    if (options.hotkey !== false) offs.push(await subscribe("show-and-tell://hotkey", onHotkey));
    return () => offs.forEach(off => off());
  }
  return {
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    getSnapshot: () => snap,
    start, stop, cancel, send, sendTranscript, dismiss, clearStartError, setPillError, loadOrphans, openOrphan, discardOrphan, onHotkey, applyState, seed, attach, setLastMode, getLastMode,
    settings: {
      get: () => call<ShowAndTellSettingsView>("show_and_tell_settings_get"),
      set: (settings: ShowAndTellSettings) => call<void>("show_and_tell_settings_set", { settings }),
    },
  };
}
export type ShowAndTellStore = ReturnType<typeof createShowAndTell>;

export const showAndTell = createShowAndTell();
export function useShowAndTell(store: ShowAndTellStore = showAndTell): ShowAndTellSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

/** "CommandOrControl+Shift+R" → "⌘⇧R" for menus. Unknown parts pass through. */
export function prettyShortcut(accelerator: string): string {
  const names: Record<string, string> = { commandorcontrol: "⌘", cmdorctrl: "⌘", command: "⌘", cmd: "⌘", super: "⌘", meta: "⌘", control: "⌃", ctrl: "⌃", alt: "⌥", option: "⌥", shift: "⇧" };
  return accelerator.split("+").map(p => names[p.trim().toLowerCase()] ?? p.trim().toUpperCase()).join("");
}
