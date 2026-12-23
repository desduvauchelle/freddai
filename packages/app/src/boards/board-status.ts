import { absoluteTime, relativeTime } from "../desktop/schedule-status";
import type { BoardMeta } from "./boards-api";

export type BoardStatusPresentation = {
  tone: "ok" | "refreshing" | "failed";
  /** The header status line. */
  line: string;
  /** Set only while failed: the banner above the board. */
  banner: { text: string } | null;
  stale: boolean;
  refreshing: boolean;
  /** One short word-group for the single-row header: "41m ago", "Refresh failed" or "Refreshing…". */
  compact: string;
};
const MINUTE = 60_000;

/** A time that has already happened. Clock skew can put it a few seconds in the future; that still reads "just now", never "in …". */
export function pastRelativeTime(ms: number, now: number): string {
  return ms > now && ms - now < MINUTE ? "just now" : relativeTime(ms, now);
}

/** Short age of a past time for one-line headers: "just now", "41m ago", "3h ago", "2d ago". */
export function compactAgo(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  if (diff < MINUTE) return "just now";
  if (diff < 60 * MINUTE) return `${Math.floor(diff / MINUTE)}m ago`;
  if (diff < 24 * 60 * MINUTE) return `${Math.floor(diff / (60 * MINUTE))}h ago`;
  return `${Math.floor(diff / (24 * 60 * MINUTE))}d ago`;
}

/** The wording for a board's freshness. Failed boards never show "Updated": old data must not look current. */
export function boardStatusPresentation(board: BoardMeta, now: number): BoardStatusPresentation {
  const updated = `Updated ${pastRelativeTime(board.updatedAt, now)}`;
  const next = board.idlePaused ? " · auto-refresh paused, not opened in 24h" : board.nextRefreshAt ? ` · next ${relativeTime(board.nextRefreshAt, now)}` : "";
  if (board.status === "failed") {
    const reason = board.statusDetail?.reason || board.refresh?.error?.reason || "Unknown error";
    const at = board.statusDetail?.at ?? board.refresh?.error?.at;
    const when = at ? ` ${pastRelativeTime(at, now)}` : "";
    const absolute = absoluteTime(board.updatedAt);
    return {
      tone: "failed", stale: true, refreshing: false, compact: "Refresh failed",
      line: `Out of date · last updated ${absolute}`,
      banner: { text: `Refresh failed${when}: ${reason.replace(/[.\s]+$/, "")}. Showing content from ${absolute}.` },
    };
  }
  if (board.status === "refreshing") {
    const since = board.statusDetail?.since ? ` (started ${pastRelativeTime(board.statusDetail.since, now)})` : "";
    return { tone: "refreshing", stale: false, refreshing: true, banner: null, compact: "Refreshing…", line: `Refreshing…${since} · ${updated}` };
  }
  const checked = board.checkedAt - board.updatedAt > MINUTE ? ` · checked ${pastRelativeTime(board.checkedAt, now)}` : "";
  return { tone: "ok", stale: false, refreshing: false, banner: null, compact: board.idlePaused ? "Paused" : compactAgo(board.updatedAt, now), line: `${updated}${checked}${next}` };
}
