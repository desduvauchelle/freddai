import { useState } from "react";
import { FileText, Loader2 } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { relativeTime } from "../desktop/schedule-status";
import type { BoardMeta, BoardScope } from "./boards-api";
import { useNow } from "./use-now";
import "./boards.css";

export type BoardsFilter = { kind: "project" | "workspace"; id: string } | null | undefined;
export type BoardGroup = { key: string; title: string; boards: BoardMeta[] };

const scopeMatches = (scope: BoardScope, filter: NonNullable<BoardsFilter>) => scope.kind === filter.kind && "id" in scope && scope.id === filter.id;
export const filterBoards = (boards: readonly BoardMeta[], filter?: BoardsFilter) => filter ? boards.filter(p => scopeMatches(p.scope, filter)) : [...boards];

/** "Global" first, then one group per workspace, then one per project (each by name); boards newest first. */
export function groupBoards(boards: readonly BoardMeta[]): BoardGroup[] {
  const groups = new Map<string, BoardGroup>();
  for (const board of boards) {
    const { scope } = board;
    const key = scope.kind === "global" ? "global" : `${scope.kind}:${scope.id}`;
    const group = groups.get(key) ?? { key, title: scope.kind === "global" ? "Global" : board.scopeLabel, boards: [] };
    group.boards.push(board); groups.set(key, group);
  }
  const rank = (key: string) => key === "global" ? 0 : key.startsWith("workspace:") ? 1 : 2;
  return [...groups.values()]
    .map(g => ({ ...g, boards: [...g.boards].sort((a, b) => b.updatedAt - a.updatedAt || a.title.localeCompare(b.title)) }))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.title.localeCompare(b.title));
}

export function BoardStatusMark({ board }: { board: Pick<BoardMeta, "status"> & { refresh?: { unattendedBlocked?: string | null } | null } }) {
  if (board.status === "failed") return <span className="board-row-failed"><i className="board-dot" aria-hidden="true" />Refresh failed</span>;
  if (board.status === "refreshing") return <span className="board-row-refreshing"><Loader2 size={12} className="board-spin" aria-hidden="true" />Refreshing…</span>;
  if (board.refresh?.unattendedBlocked) return <span className="board-row-blocked" title={board.refresh.unattendedBlocked}>Will ask for approval</span>;
  return null;
}

type Props = {
  boards: readonly BoardMeta[]; error: string | null; loaded: boolean; onRetry: () => void; onOpen: (id: string) => void;
  filter?: BoardsFilter; desktop?: boolean;
};

/** The list of boards, grouped by scope. A failed list load shows an inline error row with Retry. */
export function BoardsHub({ boards, error, loaded, onRetry, onOpen, filter, desktop }: Props) {
  const now = useNow();
  const [archived, setArchived] = useState(false);
  const scoped = filterBoards(boards, filter);
  const live = scoped.filter(p => !p.archived), old = scoped.filter(p => p.archived);
  const groups = groupBoards(archived ? scoped : live);
  return <div className="boards-hub" data-desktop={desktop || undefined}>
    {error && <div className="board-inline-error" role="alert"><span>Could not load boards: {error}</span><Button variant="outline" size="sm" className="board-tap" onClick={onRetry}>Retry</Button></div>}
    {!loaded && !error && <p className="boards-empty" role="status"><Loader2 size={16} className="board-spin" aria-hidden="true" /> Loading boards…</p>}
    {loaded && !groups.length && !error && <p className="boards-empty">Ask an agent to build a board — it will appear here.</p>}
    {groups.map(group => <section key={group.key} className="boards-group" aria-label={group.title}>
      <h2>{group.title}</h2>
      {group.boards.map(board => <button key={board.id} type="button" className="boards-row" data-status={board.status} data-archived={board.archived || undefined} onClick={() => onOpen(board.id)}>
        <FileText size={18} aria-hidden="true" />
        <span className="boards-row-text">
          <strong>{board.title}</strong>
          {board.description && <small className="boards-row-description">{board.description}</small>}
          <small className="boards-row-meta"><BoardStatusMark board={board} />{board.status === "failed" ? <span>Last updated {relativeTime(board.updatedAt, now)}</span> : <span>Updated {relativeTime(board.updatedAt, now)}</span>}{board.archived && <span>Archived</span>}</small>
        </span>
      </button>)}
    </section>)}
    {old.length > 0 && <label className="boards-archived-toggle"><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} />Archived ({old.length})</label>}
  </div>;
}
