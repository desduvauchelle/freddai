import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { UNKNOWN_FOCUS, fromWire, sameFocus, toReport, type CallFocus } from "../conversation/callFocus";

/** Focus failures are loud: one structured console.error per distinct error, and the chip says "Focus unavailable" until focus is readable again. */
const seen = new Set<string>();
let lastError: string | null = null;
const subscribers = new Set<() => void>();
function setError(next: string | null) { if (lastError !== next) { lastError = next; subscribers.forEach(fn => fn()); } }
export function reportFocusError(where: string, error: unknown) {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : (() => { try { return JSON.stringify(error); } catch { return String(error); } })();
  const key = `${where}:${text}`;
  if (!seen.has(key)) { seen.add(key); console.error("call_focus_error", { where, message: text }); }
  setError(`${where}: ${text}`);
}
/** Test hook: forget which errors were already logged. */
export function resetCallFocusErrors() { seen.clear(); setError(null); }
/** The latest focus failure ("where: message"), or null while focus works. */
export function useCallFocusError(): string | null {
  return useSyncExternalStore(fn => { subscribers.add(fn); return () => { subscribers.delete(fn); }; }, () => lastError, () => null);
}

/** Tells the Mac which window shows what; Rust knows the window label. */
export function clearCallFocus(): Promise<void> {
  return Promise.resolve(invoke("call_focus_clear")).then(() => undefined, error => reportFocusError("call_focus_clear", error));
}

/**
 * Every desktop window (main and pop-outs) reports what IT shows whenever that changes (debounced, identical reports skipped).
 * `epoch` changes when the set of accounts changes identity: this window's previous report is cleared, then this window reports again.
 */
export function useReportWindowFocus(focus: CallFocus, enabled: boolean, epoch: string) {
  const last = useRef<CallFocus | null>(null);
  const lastEpoch = useRef(epoch);
  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => {
      void (async () => {
        if (lastEpoch.current !== epoch) { lastEpoch.current = epoch; last.current = null; await clearCallFocus(); }
        if (sameFocus(last.current, focus)) return;
        last.current = focus;
        try { await invoke("call_focus_report", { focus: toReport(focus) }); }
        catch (error) { last.current = null; reportFocusError("call_focus_report", error); }
      })();
    }, 50);
    return () => clearTimeout(timer);
  }, [focus, enabled, epoch]);
}

/** One shared mirror per process (a single `call_focus_current` + one event listener), however many components read it. */
const mirrorStore = { mirror: null as CallFocus | null, refs: 0, generation: 0, unlisten: null as (() => void) | null, subs: new Set<() => void>() };
const notifyMirror = () => mirrorStore.subs.forEach(fn => fn());
function applyMirror(next: CallFocus) { if (!sameFocus(mirrorStore.mirror, next)) { mirrorStore.mirror = next; notifyMirror(); } }
function startMirror() {
  const generation = ++mirrorStore.generation;
  const live = () => generation === mirrorStore.generation;
  let eventSeen = false;
  const accept = (where: string, payload: unknown) => {
    if (!live()) return;
    if (where === "call-focus://changed") eventSeen = true;
    else if (eventSeen) return; // an event already delivered something newer than this answer
    const next = fromWire(payload);
    if (next === UNKNOWN_FOCUS) { reportFocusError(where, `unreadable focus payload: ${JSON.stringify(payload)?.slice(0, 200)}`); applyMirror(UNKNOWN_FOCUS); return; }
    setError(null);
    applyMirror(next);
  };
  void listen("call-focus://changed", event => accept("call-focus://changed", event.payload)).then(
    fn => { if (live()) mirrorStore.unlisten = fn; else fn(); },
    error => { reportFocusError("call-focus://changed", error); if (live()) applyMirror(UNKNOWN_FOCUS); });
  void Promise.resolve(invoke("call_focus_current")).then(
    payload => accept("call_focus_current", payload),
    error => { reportFocusError("call_focus_current", error); if (live()) applyMirror(UNKNOWN_FOCUS); });
}
function stopMirror() {
  mirrorStore.generation++;
  mirrorStore.unlisten?.(); mirrorStore.unlisten = null;
  mirrorStore.mirror = null;
}
const subscribeMirror = (fn: () => void) => { mirrorStore.subs.add(fn); return () => { mirrorStore.subs.delete(fn); }; };

/**
 * A live mirror of the Mac-wide focus (whichever Freddai window is key): `call_focus_current` once, then every `call-focus://changed`.
 * `getFocus` is synchronous for the call controller. A rejected command or a payload that is not a focus is `none/unknown`, logged and shown.
 */
export function useMacCallFocus(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    // Keep the increment separate. The desktop React compiler tested the post-increment
    // value against zero, so the first subscriber never installed the native listener.
    mirrorStore.refs += 1;
    if (mirrorStore.refs === 1) startMirror();
    return () => {
      mirrorStore.refs -= 1;
      if (mirrorStore.refs === 0) { stopMirror(); notifyMirror(); }
    };
  }, [enabled]);
  const focus = useSyncExternalStore(subscribeMirror, () => enabled ? mirrorStore.mirror : null, () => null);
  const error = useCallFocusError();
  const getFocus = useCallback((): CallFocus | null => enabled ? mirrorStore.mirror ?? UNKNOWN_FOCUS : null, [enabled]);
  return { focus, getFocus, error };
}
