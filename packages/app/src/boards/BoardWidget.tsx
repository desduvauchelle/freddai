import { useEffect, useState } from "react";
import { AlertTriangle, ExternalLink, Loader2, PinOff } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { ProjectPill } from "../ProjectPill";
import { BoardFrame } from "./BoardFrame";
import { errorText, type BoardMeta, type BoardsClient, type BoardWidgetSize } from "./boards-api";
import { boardStatusPresentation } from "./board-status";
import { useNow } from "./use-now";
import "./boards.css";

export const WIDGET_SIZES: readonly { id: BoardWidgetSize; label: string; short: string; height: number }[] = [
  { id: "small", label: "Small", short: "S", height: 220 },
  { id: "medium", label: "Medium", short: "M", height: 380 },
  { id: "large", label: "Large", short: "L", height: 600 },
];

type Props = {
  board: BoardMeta; client: BoardsClient;
  /** Re-reads the board list after a pin, resize or unpin. */
  onChanged: () => void | Promise<void>;
  /** Opens the full board (same path as a board chip). */
  onOpen: (id: string) => void;
  onOpenThread?: (id: string) => void;
  /** Colour of the project / workspace tag. */
  scopeColor?: string | null;
};

/** A pinned board on Home: trusted header (title, scope, freshness, size, Open, Unpin) over the live sandboxed board. */
export function BoardWidget({ board, client, onChanged, onOpen, onOpenThread, scopeColor }: Props) {
  const now = useNow();
  const status = boardStatusPresentation(board, now);
  const [html, setHtml] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [pendingSize, setPendingSize] = useState<BoardWidgetSize | null>(null);
  const size = pendingSize ?? board.dashboard?.size ?? "medium";
  const height = WIDGET_SIZES.find(s => s.id === size)?.height ?? 380;

  // Reload only when the board's content changed (version/hash), not on every poll.
  useEffect(() => {
    let cancelled = false;
    setLoadError("");
    client.get(board.id).then(result => { if (!cancelled) setHtml(result.html); })
      .catch(e => { console.warn("[boards] could not load widget html", board.id, e); if (!cancelled) setLoadError(errorText(e)); });
    return () => { cancelled = true; };
  }, [client, board.id, board.version, board.hash, retry]);
  useEffect(() => { if (pendingSize && board.dashboard?.size === pendingSize) setPendingSize(null); }, [pendingSize, board.dashboard?.size]);

  const run = async (work: () => Promise<unknown>, onFail?: () => void) => {
    setBusy(true); setActionError("");
    try { await work(); await onChanged(); }
    catch (e) { console.warn("[boards] widget action failed", board.id, e); onFail?.(); setActionError(errorText(e)); }
    finally { setBusy(false); }
  };
  const resize = (next: BoardWidgetSize) => {
    if (next === size) return;
    setPendingSize(next);
    void run(() => client.pinToDashboard(board.id, next), () => setPendingSize(null));
  };

  return <article className="board-widget" data-size={size} data-tone={status.tone} aria-label={`${board.title} widget`}>
    <header className="board-widget-header">
      <div className="board-widget-title">
        <h3 title={board.title}>{board.title}</h3>
        <div className="board-widget-meta">
          {board.scope.kind !== "global" && <ProjectPill name={board.scopeLabel} color={scopeColor} />}
          <span className="board-widget-status" data-tone={status.tone} role="status">
            {status.refreshing ? <Loader2 size={11} className="board-spin" aria-hidden="true" /> : <i className="board-widget-dot" aria-hidden="true" />}
            {status.compact}
          </span>
        </div>
      </div>
      <div className="board-widget-sizes" role="group" aria-label="Widget size">
        {WIDGET_SIZES.map(s => <button key={s.id} type="button" aria-label={s.label} title={s.label} aria-pressed={size === s.id} disabled={busy} onClick={() => resize(s.id)}>{s.short}</button>)}
      </div>
      <Button variant="ghost" size="icon" className="board-widget-action" aria-label="Open board" title="Open board" onClick={() => onOpen(board.id)}><ExternalLink size={14} aria-hidden="true" /></Button>
      <Button variant="ghost" size="icon" className="board-widget-action" aria-label="Unpin from Home" title="Unpin from Home" disabled={busy} onClick={() => void run(() => client.unpinFromDashboard(board.id))}><PinOff size={14} aria-hidden="true" /></Button>
    </header>
    {actionError && <p className="board-widget-error" role="alert"><AlertTriangle size={13} aria-hidden="true" />{actionError}</p>}
    <div className="board-widget-body" style={{ height }} data-stale={status.stale || undefined}>
      {loadError ? <p className="board-widget-error board-widget-load-error" role="alert"><AlertTriangle size={13} aria-hidden="true" />Could not load this board: {loadError} <Button variant="link" size="sm" onClick={() => setRetry(n => n + 1)}>Retry</Button></p>
        : html != null ? <BoardFrame html={html} title={board.title} boardId={board.id} onOpenThread={onOpenThread} onOpenBoard={onOpen} />
        : <div className="board-frame-loading" role="status"><Loader2 className="board-spin" size={16} aria-hidden="true" />Loading board…</div>}
    </div>
  </article>;
}
