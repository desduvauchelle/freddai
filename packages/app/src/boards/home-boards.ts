import { pastRelativeTime } from "./board-status";
import type { BoardMeta } from "./boards-api";

/** One row of the phone home screen: a global board the owner can open in a sheet. Plain data so it crosses the native bridge. */
export type HomeBoardLink = {
  id: string; title: string;
  /** "Updated 20 minutes ago": when the content last changed. */
  updated: string;
  status: "ok" | "refreshing" | "failed";
};

/** Non-archived global boards, most recently changed first. */
export function globalHomeBoards(boards: readonly BoardMeta[], now: number): HomeBoardLink[] {
  return boards
    .filter(p => !p.archived && p.scope.kind === "global")
    .sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title))
    .map(p => ({ id: p.id, title: p.title, updated: `Updated ${pastRelativeTime(p.updatedAt, now)}`, status: p.status }));
}


/** Non-archived boards of one scope (`excludePinned`: leave out boards pinned to Home as widgets, which are never also chips) (global, one workspace or one project), most recently changed first. Shared by the Mac and companion dashboards. */
export function scopedLiveBoards(boards: readonly BoardMeta[], scope: "global" | { kind: "workspace" | "project"; id: string }, opts: { excludePinned?: boolean } = {}): BoardMeta[] {
  return boards
    .filter(p => !p.archived && !(opts.excludePinned && p.dashboard) && (scope === "global" ? p.scope.kind === "global" : p.scope.kind === scope.kind && "id" in p.scope && p.scope.id === scope.id))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title));
}

/** Home scope filter: global boards plus those scoped to the chosen workspace (and its projects) or project. `projectIds` is the scoped project set, `workspaceId` the chosen workspace (null when only a project is chosen). Unscoped (`projectIds` null) returns the list unchanged. */
export function boardsInHomeScope<T extends Pick<BoardMeta, "scope">>(boards: readonly T[], projectIds: ReadonlySet<string> | null, workspaceId: string | null): readonly T[] {
  if (!projectIds) return boards;
  return boards.filter(b => b.scope.kind === "global" || (b.scope.kind === "workspace" && b.scope.id === workspaceId) || (b.scope.kind === "project" && projectIds.has(b.scope.id)));
}
