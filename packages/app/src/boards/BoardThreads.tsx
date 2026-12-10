import type { BoardMeta, BoardThread } from "./boards-api";
import { relativeTime } from "../desktop/schedule-status";

/** Ids of the schedules that refresh boards. A thread started by one of them belongs to its board, not to the chat lists. */
export function boardScheduleIds(boards: readonly Pick<BoardMeta, "refresh">[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const p of boards ?? []) if (p.refresh?.scheduleId) ids.add(p.refresh.scheduleId);
  return ids;
}

/** Ids of every thread a board's refresh started that the user must act on or that failed: these stay in the normal lists. */
export function boardThreadsNeedingYou(boards: readonly Pick<BoardMeta, "threads">[] | undefined): Set<string> {
  const ids = new Set<string>();
  for (const p of boards ?? []) for (const t of p.threads ?? []) if (t.needsYou || t.status === "failed") ids.add(t.id);
  return ids;
}

/**
 * True for a thread that belongs to a board (its refresh schedule started it) and is fine on its own: it is listed under
 * the board's Threads button instead. A run that needs the user, or failed, stays visible in the normal lists.
 */
export function isHiddenBoardThread(
  thread: { id: string; status?: string; schedule_id?: string | null; scheduleId?: string | null; pending?: unknown },
  scheduleIds: ReadonlySet<string>,
  needsYou: ReadonlySet<string> = new Set(),
): boolean {
  const sid = thread.schedule_id ?? thread.scheduleId;
  if (!sid || !scheduleIds.has(sid)) return false;
  return !(needsYou.has(thread.id) || thread.status === "failed" || thread.status === "waiting" || thread.status === "attention" || !!thread.pending);
}

const statusLabel = (t: BoardThread) => t.needsYou ? "Needs you" : t.status === "running" || t.status === "starting" ? "Running" : t.status === "failed" ? "Failed" : t.status === "done" ? "Done" : t.status;

/** The popover/sheet body of the board's Threads button. */
export function BoardThreadsList({ threads, now, onOpen }: { threads: readonly BoardThread[]; now: number; onOpen: (id: string) => void }) {
  if (!threads.length) return <p className="board-threads-empty" role="status">No refresh runs yet</p>;
  return <ul className="board-threads-list" aria-label="Refresh threads">
    {threads.map(t => <li key={t.id}>
      <button type="button" className="board-thread-row" data-status={t.needsYou ? "waiting" : t.status} onClick={() => onOpen(t.id)}>
        <span className="board-thread-dot" aria-hidden="true" />
        <span className="board-thread-main"><strong>{t.title || "Refresh run"}</strong><small>{statusLabel(t)}</small></span>
        <time dateTime={new Date(t.updated).toISOString()}>{relativeTime(t.updated, now)}</time>
      </button>
    </li>)}
  </ul>;
}
