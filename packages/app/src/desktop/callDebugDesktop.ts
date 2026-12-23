import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { startCallDebug, stopCallDebug, type DebugEvent } from "../conversation/callDebug";

/** Desktop calls: when a call becomes active and the Mac's Call debug recording preference is on, record it (src `desktop-ui`); final flush when it ends. */
export function useDesktopCallDebug(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    let cancelled = false, started = false;
    void (async () => {
      try {
        const state = await invoke<{ enabled: boolean; session: string | null } | undefined>("call_debug_state");
        if (cancelled || !state?.enabled || !state.session) return;
        started = true;
        startCallDebug({ session: state.session, src: "desktop-ui", send: (events: DebugEvent[], final: boolean) => invoke("call_debug_events", { events, final }) });
      } catch (e) { console.warn("[call-debug] could not read call_debug_state", e instanceof Error ? e.message : String(e)); }
    })();
    return () => { cancelled = true; if (started) void stopCallDebug(); };
  }, [active]);
}
