/** Where the reader was in a thread's transcript: distance from the bottom edge and whether they were following the newest message. */
export type ScrollPosition = { distanceFromBottom: number; pinned: boolean };

export const SCROLL_MEMORY_MAX = 200;

// Map iteration order is recency order: first = least recently written.
const positions = new Map<string, ScrollPosition>();

export function rememberScroll(threadId: string, position: ScrollPosition): void {
  positions.delete(threadId);
  positions.set(threadId, { distanceFromBottom: Math.max(0, Math.round(position.distanceFromBottom)), pinned: position.pinned });
  while (positions.size > SCROLL_MEMORY_MAX) positions.delete(positions.keys().next().value as string);
}
export const recallScroll = (threadId: string): ScrollPosition | undefined => positions.get(threadId);
export const forgetScroll = (threadId: string): void => { positions.delete(threadId); };
export const resetScrollMemory = (): void => { positions.clear(); };
/** For a later task that persists positions across relaunch. */
export const exportScrollPositions = (): Record<string, ScrollPosition> => Object.fromEntries(positions);
export function importScrollPositions(data: unknown): void {
  if (!data || typeof data !== "object") return;
  for (const [id, p] of Object.entries(data as Record<string, unknown>)) {
    const v = p as Partial<ScrollPosition> | null;
    if (v && typeof v.distanceFromBottom === "number" && Number.isFinite(v.distanceFromBottom) && typeof v.pinned === "boolean") rememberScroll(id, { distanceFromBottom: v.distanceFromBottom, pinned: v.pinned });
  }
}
