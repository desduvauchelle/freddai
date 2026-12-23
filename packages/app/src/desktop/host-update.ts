/** Shown when no thread is running: the native layer is about to switch to the newly installed build on its own. */
export const HOST_UPDATE_NOTICE = "New Freddai build installed. Switching over now.";
/** How long the notice stays; it is shown once per stale-host episode, never sticky. */
export const HOST_UPDATE_TOAST_MS = 10_000;

export const RESTART_NOW_LABEL = "Restart now";

const RUNNING = ["starting", "running", "waiting"];

export function runningThreadCount(db: { sessions?: { status: string }[] } | null | undefined): number {
  return (db?.sessions ?? []).filter(s => RUNNING.includes(s.status)).length;
}

export function hostUpdateNotice(db: { host_update_pending?: boolean; sessions?: { status: string }[] } | null | undefined): string | null {
  if (!db?.host_update_pending) return null;
  const n = runningThreadCount(db);
  return n > 0 ? `New Freddai build installed. It switches over automatically when ${n === 1 ? "the running thread finishes" : `the ${n} running threads finish`}.` : HOST_UPDATE_NOTICE;
}

/** A poll can fail briefly while the host restarts during an upgrade; only a sustained failure is worth an error banner. */
export const POLL_FAILURES_BEFORE_ERROR = 3;

export function shouldSurfacePollError(consecutiveFailures: number): boolean {
  return consecutiveFailures >= POLL_FAILURES_BEFORE_ERROR;
}

/** An older host rejects options the new frontend offers; say so instead of showing the bare host error. */
export function launchErrorMessage(error: string, db: { host_update_pending?: boolean } | null | undefined): string {
  if (!db?.host_update_pending) return error;
  if (!error.startsWith("Unsupported ") && error !== "Invalid model configuration") return error;
  return `${error}. The background host has not restarted since the last update, so this option is not available yet. Use "Restart now" in the update banner.`;
}

/** What `restart_host_now` returns: the threads to resume once the new host is up. */
export type RestartResult = { interrupted: number; resume: string[]; forced: boolean };

export type RestartPhase =
  | { kind: "restarting"; count: number }
  | { kind: "done"; text: string }
  | { kind: "failed"; error: string; label?: string };

export function restartingNotice(count: number): string {
  return count > 0
    ? `Restarting… ${count} ${count === 1 ? "thread" : "threads"} will resume automatically.`
    : "Restarting…";
}

/** Success text; a thread that could not resume is always named in the count, never hidden. */
export function restartDoneNotice(resumed: number, failed: number): string {
  if (failed > 0) return `Restarted. Resumed ${resumed} ${resumed === 1 ? "thread" : "threads"}, ${failed} failed to resume — open ${failed === 1 ? "it" : "them"} to retry.`;
  return resumed > 0 ? `Restarted. Resumed ${resumed} ${resumed === 1 ? "thread" : "threads"}.` : "Restarted.";
}

export function restartFailedNotice(error: string): string {
  return `Restart failed: ${error}`;
}

/** What the native layer reports after replacing a background host that predates the current macOS login session. */
export type HostSessionRestart = { reason: "login_session"; resume?: string[]; interrupted?: number; forced?: boolean; error?: string };

export const SESSION_RESTART_PREFIX = "macOS started a new login session";

/** Success text: the restart happened on its own, so say why, and that running threads were resumed. */
export function sessionRestartDoneNotice(resumed: number, failed: number): string {
  const base = `${SESSION_RESTART_PREFIX}, so Freddai restarted its background service.`;
  if (failed > 0) return `${base} Resumed ${resumed} ${resumed === 1 ? "thread" : "threads"}, ${failed} failed to resume — open ${failed === 1 ? "it" : "them"} to retry.`;
  return resumed > 0 ? `${base} Running ${resumed === 1 ? "thread was" : "threads were"} resumed.` : base;
}

/** Failure text: names the error and the manual way out. */
export function sessionRestartFailedNotice(error: string): string {
  return `${SESSION_RESTART_PREFIX}, but Freddai could not restart its background service: ${error}`;
}

/** Ids to auto-resume: the persisted list, minus threads that cannot be blindly continued. */
export function autoResumeTargets<T extends { id: string; archived?: unknown; deleted_at?: unknown; pending?: unknown }>(
  ids: string[], sessions: T[] | undefined, carried: (pending: unknown) => boolean,
): T[] {
  const wanted = new Set(ids);
  return (sessions ?? []).filter(s => wanted.has(s.id) && !s.archived && s.deleted_at == null && !carried(s.pending));
}
