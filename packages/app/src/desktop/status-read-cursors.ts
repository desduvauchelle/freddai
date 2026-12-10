import type { Session } from "./types";

/** Presentation only: never write these cursors back to the host. */
export function statusReadCursors(threads: readonly Pick<Session, "id" | "status" | "updated" | "pinned">[], read: Record<string, number>, ignoreUnread: boolean, unreadForPinned = false): Record<string, number> {
  if (!ignoreUnread) return read;
  const display = { ...read };
  for (const thread of threads) {
    // Pinned exception: keep the real read cursor so these threads behave as if the experiment were off.
    if (unreadForPinned && thread.pinned) continue;
    if (thread.status === "done") display[thread.id] = thread.updated;
    // An error needs attention regardless of whether its transcript has been viewed.
    if (thread.status === "failed") delete display[thread.id];
  }
  return display;
}
