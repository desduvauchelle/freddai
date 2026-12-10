import { FileText, LayoutGrid, Loader2 } from "lucide-react";
import { pastRelativeTime } from "./board-status";
import type { BoardStatus } from "./boards-api";
import { useNow } from "./use-now";
import "./boards.css";

/** What a chip needs from a board. `updated` overrides the age computed from `updatedAt` (callers that format it themselves). */
export type BoardChipItem = { id: string; title: string; status: BoardStatus; updatedAt?: number; updated?: string };

/** Boards shown in a project card footer before "+N more". */
export const FOOTER_BOARD_LIMIT = 3;

/** The status hint under a strip chip: "Updated 20 minutes ago", "Refreshing…" or "Refresh failed". Empty when the age is unknown. */
export function boardChipHint(board: BoardChipItem, now: number): string {
  if (board.status === "failed") return "Refresh failed";
  if (board.status === "refreshing") return "Refreshing…";
  return board.updated ?? (board.updatedAt != null ? `Updated ${pastRelativeTime(board.updatedAt, now)}` : "");
}
/** Spoken label: "Open board Alpha, refresh failed". The title is never followed by a literal "status", so a title like "Acme status" is not read twice. */
export function boardChipLabel(board: BoardChipItem, now: number): string {
  const status = board.status === "failed" ? "refresh failed" : board.status === "refreshing" ? "refreshing" : boardChipHint(board, now).toLowerCase();
  return `Open board ${board.title}${status ? `, ${status}` : ""}`;
}

type Props = {
  boards: readonly BoardChipItem[];
  onOpen: (id: string) => void;
  /** Opens the Boards hub (optionally filtered by the caller). Strip: the "All boards" link. Footer: the "+N more" button. */
  onShowAll?: () => void;
  /** `strip` (global and workspace boards, status hint) or `footer` (project card, compact, at most FOOTER_BOARD_LIMIT). */
  variant?: "strip" | "footer";
  /** Accessible name of the group, e.g. "Global boards". */
  label?: string;
  /** Strip link text. */
  allLabel?: string;
  /** Strip only. `link` (default): a text link pushed to the far right. `icon`: an icon-only chip right after the last board (Studio). */
  showAllAs?: "link" | "icon";
};

/** Board chips for the dashboards (Mac and companion). Renders nothing when there is nothing to show. */
export function BoardChips({ boards, onOpen, onShowAll, variant = "strip", label = "Boards", allLabel = "All boards", showAllAs = "link" }: Props) {
  const now = useNow();
  const footer = variant === "footer";
  if (!boards.length && (footer || !onShowAll)) return null;
  const shown = footer ? boards.slice(0, FOOTER_BOARD_LIMIT) : boards;
  const allIcon = !footer && showAllAs === "icon" && !!onShowAll;
  const more = footer ? boards.length - shown.length : 0;
  return <div className="board-chips" data-variant={variant} role="group" aria-label={label}>
    <div className="board-chips-list">
      {shown.map(board => {
        const hint = footer ? "" : boardChipHint(board, now);
        return <button key={board.id} type="button" className="board-chip-button" data-status={board.status} title={board.title} aria-label={boardChipLabel(board, now)} onClick={() => onOpen(board.id)}>
          <FileText size={footer ? 12 : 14} aria-hidden="true" />
          <span className="board-chip-text"><span className="board-chip-title">{board.title}</span>{hint && <small className="board-chip-hint">{board.status === "failed" && <i className="board-dot" aria-hidden="true" />}{board.status === "refreshing" && <Loader2 size={11} className="board-spin" aria-hidden="true" />}{hint}</small>}</span>
          {footer && board.status === "failed" && <i className="board-dot" aria-hidden="true" />}
          {footer && board.status === "refreshing" && <Loader2 size={11} className="board-spin" aria-hidden="true" />}
        </button>;
      })}
      {more > 0 && onShowAll && <button type="button" className="board-chip-more" aria-label={`Show ${more} more ${more === 1 ? "board" : "boards"}`} onClick={onShowAll}>+{more} more</button>}
      {allIcon && <button type="button" className="board-chip-button board-chip-all-icon" aria-label={allLabel} title={allLabel} onClick={onShowAll}><LayoutGrid size={16} aria-hidden="true" /></button>}
    </div>
    {!footer && onShowAll && !allIcon && <button type="button" className="board-chips-all" onClick={onShowAll}>{allLabel}</button>}
  </div>;
}
