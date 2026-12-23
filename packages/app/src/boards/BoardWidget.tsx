import { useEffect, useState } from "react";
import { AlertTriangle, Check, FolderInput, Loader2, MoreHorizontal, PanelRight, PinOff, RefreshCw, SquareArrowOutUpRight, Square, Trash2 } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { BoardFrame } from "./BoardFrame";
import { errorText, openBoardWindow, userIsLooking, type BoardMeta, type BoardScope, type BoardsClient, type BoardWidgetSize } from "./boards-api";
import { boardStatusPresentation } from "./board-status";
import { useNow } from "./use-now";
import "./boards.css";

export const WIDGET_SIZES: readonly { id: BoardWidgetSize; label: string; short: string; height: number }[] = [
  { id: "small", label: "Small", short: "S", height: 220 },
  { id: "medium", label: "Medium", short: "M", height: 380 },
  { id: "large", label: "Large", short: "L", height: 600 },
];

/** Visibly distinct glyph sizes for S / M / L (px). */
const SIZE_ICON_PX: Record<BoardWidgetSize, number> = { small: 9, medium: 12, large: 15 };

export type BoardScopeOptions = { workspaces: readonly { id: string; name: string }[]; projects: readonly { id: string; name: string; workspaceId?: string }[] };

const sameScope = (a: BoardScope, b: BoardScope) => a.kind === b.kind && (a.kind === "global" || (b.kind !== "global" && a.id === b.id));

type Props = {
  board: BoardMeta; client: BoardsClient;
  /** Where the board can be moved to. Without any, the "Move to…" submenu is hidden. */
  scopeOptions?: BoardScopeOptions;
  /** Re-reads the board list after a pin, resize or unpin. */
  onChanged: () => void | Promise<void>;
  /** Opens the board in the sidebar sheet (same path as a board chip). */
  onOpen: (id: string) => void;
  onOpenThread?: (id: string) => void;
};

/** A pinned board on Home: trusted header (the title tag, which opens the sidebar, and one ⋯ menu beside it) over the live sandboxed board. Scope and freshness live in the opened board, not here. */
export function BoardWidget({ board, client, scopeOptions, onChanged, onOpen, onOpenThread }: Props) {
  const now = useNow();
  const status = boardStatusPresentation(board, now);
  const [html, setHtml] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [pendingSize, setPendingSize] = useState<BoardWidgetSize | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const size = pendingSize ?? board.dashboard?.size ?? "medium";
  const height = WIDGET_SIZES.find(s => s.id === size)?.height ?? 380;

  // Reload only when the board's content changed (version/hash), not on every poll.
  useEffect(() => {
    let cancelled = false;
    setLoadError("");
    client.get(board.id, { viewed: userIsLooking() }).then(result => { if (!cancelled) setHtml(result.html); })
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

  const openWindow = () => { setActionError(""); openBoardWindow(board.id).catch(e => { console.warn("[boards] could not open board window", board.id, e); setActionError(errorText(e)); }); };
  const refreshing = board.status === "refreshing";
  const scopes: { wsId: string; ws: { id: string; name: string } | null; projects: BoardScopeOptions["projects"][number][] }[] = scopeOptions ? [
    ...scopeOptions.workspaces.map(ws => ({ wsId: ws.id, ws, projects: scopeOptions.projects.filter(p => p.workspaceId === ws.id) })),
    { wsId: "", ws: null, projects: scopeOptions.projects.filter(p => !p.workspaceId || !scopeOptions.workspaces.some(w => w.id === p.workspaceId)) },
  ].filter(g => g.ws || g.projects.length) : [];
  const scopeItem = (key: string, label: string, scope: BoardScope, indent = false) => <DropdownMenuItem key={key} disabled={busy} className={indent ? "pl-6" : undefined} onSelect={() => { if (!sameScope(scope, board.scope)) void run(() => client.setScope(board.id, scope)); }}>
    {sameScope(scope, board.scope) ? <Check aria-hidden="true" /> : <span className="size-4 shrink-0" aria-hidden="true" />}{label}
  </DropdownMenuItem>;

  return <article className="board-widget" data-size={size} data-tone={status.tone} aria-label={`${board.title} widget`}>
    <header className="board-widget-header">
      {/* The title button and the ⋯ menu are siblings: nothing in the menu can bubble into "open the board". */}
      <h3 className="board-widget-heading"><button type="button" className="board-widget-title" title={board.title} onClick={() => onOpen(board.id)}><span>{board.title}</span></button></h3>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="board-widget-action" aria-label="Widget options" title="Widget options"><MoreHorizontal size={14} aria-hidden="true" /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={busy} onSelect={() => void run(() => client.unpinFromDashboard(board.id))}><PinOff aria-hidden="true" />Unpin from home</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => onOpen(board.id)}><PanelRight aria-hidden="true" />Open in sidebar</DropdownMenuItem>
          <DropdownMenuItem onSelect={openWindow}><SquareArrowOutUpRight aria-hidden="true" />Open in new window</DropdownMenuItem>
          <DropdownMenuItem disabled={busy || !board.refreshable || refreshing} onSelect={() => void run(() => client.refresh(board.id))}>
            {refreshing ? <Loader2 className="board-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}{refreshing ? "Refreshing…" : "Refresh"}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Size</DropdownMenuLabel>
          <div role="radiogroup" aria-label="Size" className="board-widget-sizes">
            {WIDGET_SIZES.map(s => <TooltipProvider key={s.id}><Tooltip><TooltipTrigger asChild>
              <button type="button" role="radio" aria-checked={size === s.id} aria-label={s.label} disabled={busy} className="board-widget-size" onClick={() => resize(s.id)}>
                <Square className="board-widget-size-icon" style={{ width: SIZE_ICON_PX[s.id], height: SIZE_ICON_PX[s.id] }} aria-hidden="true" />
              </button>
            </TooltipTrigger><TooltipContent>{s.label} size</TooltipContent></Tooltip></TooltipProvider>)}
          </div>
          {scopes.length > 0 && <>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger><FolderInput aria-hidden="true" />Move to…</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {scopeItem("global", "Global (all workspaces)", { kind: "global" })}
                {scopes.map(g => <div key={g.wsId || "other"}>
                  <DropdownMenuSeparator />
                  {g.ws ? scopeItem(`w:${g.ws.id}`, g.ws.name, { kind: "workspace", id: g.ws.id }) : <DropdownMenuLabel>Other projects</DropdownMenuLabel>}
                  {g.projects.map(p => scopeItem(`p:${p.id}`, p.name, { kind: "project", id: p.id }, true))}
                </div>)}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </>}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => setConfirmDelete(true)}><Trash2 aria-hidden="true" />Delete board…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
    {actionError && <p className="board-widget-error" role="alert"><AlertTriangle size={13} aria-hidden="true" />{actionError}</p>}
    <div className="board-widget-body" style={{ height }} data-stale={status.stale || undefined}>
      {loadError ? <p className="board-widget-error board-widget-load-error" role="alert"><AlertTriangle size={13} aria-hidden="true" />Could not load this board: {loadError} <Button variant="link" size="sm" onClick={() => setRetry(n => n + 1)}>Retry</Button></p>
        : html != null ? <BoardFrame html={html} title={board.title} boardId={board.id} client={client} onOpenThread={onOpenThread} onOpenBoard={onOpen} />
        : <div className="board-frame-loading" role="status"><Loader2 className="board-spin" size={16} aria-hidden="true" />Loading board…</div>}
    </div>
    <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
      <DialogContent>
        <DialogHeader><DialogTitle>Delete “{board.title}”?</DialogTitle><DialogDescription>This removes the board and all its versions. This cannot be undone.</DialogDescription></DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={() => { setConfirmDelete(false); void run(() => client.action(board.id, "delete")); }}>Delete</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </article>;
}
