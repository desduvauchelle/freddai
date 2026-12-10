import { useCallback, useEffect, useRef, useState } from "react";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";

export type ProjectServerState = "stopped" | "starting" | "running" | "failed";
/** Status of a project's dev server, as returned by the host `project_server_*` commands. */
export type ProjectServerStatus = {
  configured: boolean; state: ProjectServerState; managed?: boolean; port?: number; url?: string;
  command?: string; cwd?: string; pid?: number; detail?: string; log?: string;
};
type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export const PROJECT_SERVER_POLL_MS = 5000;

/**
 * Polls every project's dev server status while the window is visible (paused while `document.hidden`), and refreshes
 * right after start/stop. A failed poll is kept in `error` (and logged once per distinct message) so callers can show it;
 * start/stop rejections are re-thrown unchanged so the caller's error path (e.g. `action(...)`) shows the detail.
 */
export function useProjectServers({ enabled, invoke = tauriInvoke, intervalMs = PROJECT_SERVER_POLL_MS }: {
  enabled: boolean; invoke?: Invoke; intervalMs?: number;
}) {
  const [statuses, setStatuses] = useState<Record<string, ProjectServerStatus>>({});
  const [error, setError] = useState("");
  const lastLogged = useRef("");
  const invokeRef = useRef(invoke);
  invokeRef.current = invoke;

  const poll = useCallback(async () => {
    try {
      const next = await invokeRef.current("project_servers_status", {}) as Record<string, ProjectServerStatus> | null;
      setStatuses(next ?? {});
      setError("");
      lastLogged.current = "";
    } catch (e) {
      const text = String(e);
      setError(text);
      if (lastLogged.current !== text) {
        lastLogged.current = text;
        console.error(JSON.stringify({ event: "desktop.project_servers_status_failed", error: text }));
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stopTimer = () => { if (timer !== undefined) { clearInterval(timer); timer = undefined; } };
    const startTimer = () => {
      stopTimer();
      if (document.hidden) return;
      void poll();
      timer = setInterval(() => void poll(), intervalMs);
    };
    const onVisibility = () => { if (document.hidden) stopTimer(); else startTimer(); };
    startTimer();
    document.addEventListener("visibilitychange", onVisibility);
    return () => { stopTimer(); document.removeEventListener("visibilitychange", onVisibility); };
  }, [enabled, intervalMs, poll]);

  const run = useCallback(async (command: "project_server_start" | "project_server_stop", id: string) => {
    try {
      const status = await invokeRef.current(command, { project: id }) as ProjectServerStatus | null;
      if (status) setStatuses(s => ({ ...s, [id]: status }));
      return status;
    } finally {
      void poll();
    }
  }, [poll]);
  const start = useCallback((id: string) => run("project_server_start", id), [run]);
  const stop = useCallback((id: string) => run("project_server_stop", id), [run]);

  return { statuses, error, start, stop, refresh: poll };
}
