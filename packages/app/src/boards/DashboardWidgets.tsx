import { useMemo } from "react";
import { BoardWidget } from "./BoardWidget";
import type { BoardMeta, BoardsClient } from "./boards-api";
import "./boards.css";

/** Pinned, non-archived boards, oldest pin first. */
export function pinnedWidgetBoards(boards: readonly BoardMeta[]): BoardMeta[] {
  const at = (b: BoardMeta) => { const t = Date.parse(b.dashboard?.pinnedAt ?? ""); return Number.isFinite(t) ? t : 0; };
  return boards.filter(b => !!b.dashboard && !b.archived).sort((a, b) => at(a) - at(b) || a.title.localeCompare(b.title));
}

type Props = {
  boards: readonly BoardMeta[]; client: BoardsClient; onChanged: () => void | Promise<void>;
  onOpen: (id: string) => void; onOpenThread?: (id: string) => void;
  /** Colour for a board's project / workspace tag. */
  scopeColor?: (scope: BoardMeta["scope"]) => string | null | undefined;
};

/** Home section of live board widgets. Renders nothing when no board is pinned. */
export function DashboardWidgets({ boards, client, onChanged, onOpen, onOpenThread, scopeColor }: Props) {
  const pinned = useMemo(() => pinnedWidgetBoards(boards), [boards]);
  if (!pinned.length) return null;
  return <section className="dashboard-widgets" aria-label="Pinned boards">
    <div className="dashboard-widgets-grid">
      {pinned.map(b => <BoardWidget key={b.id} board={b} client={client} onChanged={onChanged} onOpen={onOpen} onOpenThread={onOpenThread} scopeColor={scopeColor?.(b.scope)} />)}
    </div>
  </section>;
}
