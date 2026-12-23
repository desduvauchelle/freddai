import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Cadence of the desktop heartbeat; the host lease lasts 45 s, so three beats fit in one lease. */
export const CALL_PRESENCE_BEAT_MS = 15_000;
export const CALL_PRESENCE_EVENT = "call-presence-changed";

let warned = false;
/** Failures must be loud, but once per session: the fallback (this window's own call) keeps the desktop working. */
function warnUnavailable(error: unknown) {
  if (warned) return;
  warned = true;
  console.warn(JSON.stringify({ event: "call_presence.unavailable", error: String(error instanceof Error ? error.message : error) }));
}
/** Test hook. */
export function resetCallPresenceWarning() { warned = false; }

const EMPTY: ReadonlySet<string> = new Set();

/**
 * Thread ids with a live voice call (this desktop or the phone companion), from the host's presence lease.
 * `localThreadId` is this window's own call: it always counts, so desktop suppression still works if the host is unreachable.
 */
export function useCallPresenceThreads(localThreadId: string | null = null): ReadonlySet<string> {
  const [remote, setRemote] = useState<ReadonlySet<string>>(EMPTY);
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    const apply = (threads: unknown) => { if (alive && Array.isArray(threads)) setRemote(new Set(threads.filter((t): t is string => typeof t === "string"))); };
    // Subscribe first, then read the initial set, so a change between the two is not lost.
    listen<{ threads: string[] }>(CALL_PRESENCE_EVENT, e => apply(e.payload?.threads)).then(
      fn => { if (alive) unlisten = fn; else fn(); },
      warnUnavailable,
    );
    Promise.resolve().then(() => invoke<string[]>("call_presence_threads")).then(apply, warnUnavailable);
    return () => { alive = false; unlisten?.(); };
  }, []);
  return useMemo(() => {
    if (!localThreadId) return remote;
    if (remote.has(localThreadId)) return remote;
    return new Set([...remote, localThreadId]);
  }, [remote, localThreadId]);
}

/** Tells the host this desktop is in a call with `threadId`: beats now and every 15 s; ends on null, change, unmount and page unload. */
export function useCallPresenceHeartbeat(threadId: string | null): void {
  useEffect(() => {
    if (!threadId) return;
    let ended = false;
    const beat = () => { Promise.resolve().then(() => invoke("call_presence_beat", { threadId })).catch(warnUnavailable); };
    const end = () => { if (ended) return; ended = true; Promise.resolve().then(() => invoke("call_presence_end")).catch(warnUnavailable); };
    beat();
    const timer = setInterval(beat, CALL_PRESENCE_BEAT_MS);
    window.addEventListener("pagehide", end);
    window.addEventListener("beforeunload", end);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", end);
      window.removeEventListener("beforeunload", end);
      end();
    };
  }, [threadId]);
}
