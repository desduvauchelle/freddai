import { compareThreadRecency, type Session } from "./types";

/** Desktop twin of the mobile `nativeRunState`: a pending decision wins over the reported status. */
export function homeRunState(thread: { status: string; pending?: unknown }): "running" | "waiting" | "failed" | "" {
  if (thread.status === "failed") return "failed";
  if (thread.pending || thread.status === "waiting") return "waiting";
  if (thread.status === "running" || thread.status === "starting") return "running";
  return "";
}

/** Per-project dashboard order: running+pinned, running, pinned, rest; recency (`compareThreadRecency`) within each tier. Sort before applying any limit. */
export function orderHomeRecent<T extends Pick<Session, "id" | "updated" | "last_user_message_at"> & { status: string; pending?: unknown; pinned?: boolean }>(threads: readonly T[]): T[] {
  const tier = (t: T) => { const running = homeRunState(t) === "running", pinned = !!t.pinned; return running && pinned ? 0 : running ? 1 : pinned ? 2 : 3; };
  return [...threads].sort((a, b) => tier(a) - tier(b) || compareThreadRecency(a, b));
}

/** A thread that still counts on the dashboard: not archived or deleted. */
export const isLiveThread = (t: { archived?: boolean; deleted_at?: unknown; status: string }) => !t.archived && t.deleted_at == null && t.status !== "archived" && t.status !== "deleted";
