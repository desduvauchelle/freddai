import { useEffect, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toast } from "@freddai/ui/components/sonner";
import { reportUiError } from "./ui-error";

export const SHOW_DASHBOARD_EVENT = "show-dashboard";
export const RELOADED_NOTICE = "Freddai reloaded this window because it had stopped responding.";

/**
 * Window > Show Dashboard. The native layer emits `show-dashboard` with a nonce; this puts the app on the dashboard home, then acks with `dashboard_home_ack`.
 * No ack within about 3 s makes the native layer reload the webview, so when `onShowDashboard` throws we report it and deliberately do not ack.
 * After such a reload `dashboard_take_recovery` is true once, and the user is told.
 */
export function useShowDashboard(onShowDashboard: () => void, enabled = true) {
  const callback = useRef(onShowDashboard);
  callback.current = onShowDashboard;
  useEffect(() => {
    if (!enabled || !isTauri()) return;
    let live = true;
    let stop: (() => void) | undefined;
    listen<{ nonce: number }>(SHOW_DASHBOARD_EVENT, event => {
      const nonce = event.payload?.nonce;
      try { callback.current(); } catch (error) {
        reportUiError("show-dashboard", error, { nonce });
        return;
      }
      Promise.resolve(invoke("dashboard_home_ack", { nonce })).catch(error => {
        console.error("ev=show_dashboard.ack_failed", nonce, error);
      });
    }).then(off => { if (live) stop = off; else off(); }, error => {
      console.error("ev=show_dashboard.listen_failed", error);
    });
    Promise.resolve(invoke<boolean>("dashboard_take_recovery")).then(recovered => {
      if (!live || recovered !== true) return;
      toast.info(RELOADED_NOTICE, { id: "dashboard-recovered", duration: 8000 });
      reportUiError("dashboard.recovered_by_reload", new Error(RELOADED_NOTICE));
    }, error => {
      console.error("ev=show_dashboard.take_recovery_failed", error);
    });
    return () => { live = false; stop?.(); };
  }, [enabled]);
}
