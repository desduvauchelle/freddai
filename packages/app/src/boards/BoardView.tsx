import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, AppWindow, ArrowLeft, ShieldQuestion, Archive, ArchiveRestore, Copy, History, Loader2, MessageCircle, MessagesSquare, MoreHorizontal, Pin, PinOff, RefreshCw, Trash2, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@freddai/ui/components/popover";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { absoluteTime } from "../desktop/schedule-status";
import { useThreadLinks } from "../conversation/ThreadLinksContext";
import { BoardFrame } from "./BoardFrame";
import { errorText, userIsLooking, type BoardMeta, type BoardsClient } from "./boards-api";
import { boardStatusPresentation } from "./board-status";
import { useNow } from "./use-now";
import { BoardThreadsList } from "./BoardThreads";
import "./boards.css";

const VIEW_RECHECK_MS = 10 * 60_000;
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

type Props = {
  board: BoardMeta; client: BoardsClient;
  /** Leaves the board (back to the hub, or closes the pane). */
  onBack: () => void;
  /** Re-reads the board list after this view changed something. */
  onChanged: () => void | Promise<void>;
  onOpenBoard?: (id: string) => void;
  desktop?: boolean;
  /** Shown in a bottom sheet (phone home): the leave button is a Close X. */
  sheet?: boolean;
  /** Back button label; "Back" by default. */
  backLabel?: string;
  /** Name of a project, for the "refresh without asking" confirmation. */
  projectName?: (id: string) => string | undefined;
  /** Opens this board in its own window. Absent where there are no native windows (phone, browser), which hides the button. A rejection is shown inline. */
  onOpenInWindow?: (id: string) => Promise<unknown>;
  /** This view is the whole window of a standalone board window: no leave button, a draggable title bar. */
  standalone?: boolean;
  /** Shows a "Chat" button in the header that calls this (opens a chat about the board). Absent where there is no chat (standalone window). */
  onChat?: () => void;
  /** Whether that chat is open (the button's pressed state). */
  chatOpen?: boolean;
};

/** One board: trusted chrome (title, freshness, Refresh, failure banner) around the untrusted sandboxed frame. */
export function BoardView({ board, client, onBack, onChanged, onOpenBoard, desktop, sheet, backLabel = "Back", projectName, onOpenInWindow, standalone, onChat, chatOpen }: Props) {
  const links = useThreadLinks();
  const now = useNow();
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const [html, setHtml] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [preview, setPreview] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmAllow, setConfirmAllow] = useState(false);
  const [retry, setRetry] = useState(0);
  const [threadsOpen, setThreadsOpen] = useState(false);
  const pinned = !!board.dashboard;
  const threadCount = board.threads?.length ?? 0;
  const threadAttention = !!board.threads?.some(t => t.needsYou || t.status === "failed");
  const status = boardStatusPresentation(board, now);
  /** Phone and iPad: one short header row. The desktop pane keeps the two-line title block. */
  const compact = !desktop;

  // Refetch whenever the polled version changes (an agent updated the board), or a different version is previewed.
  useEffect(() => {
    let cancelled = false;
    setLoadError("");
    client.get(board.id, preview ?? undefined, { viewed: preview == null && userIsLooking() }).then(result => { if (!cancelled) setHtml(result.html); })
      .catch(e => { console.warn("[boards] could not load board html", board.id, e); if (!cancelled) setLoadError(errorText(e)); });
    return () => { cancelled = true; };
  }, [client, board.id, board.version, preview, retry]);
  // A board that stays open and is looked at again counts as used (and catches up if it was paused): at most one
  // check per 10 minutes per mounted view.
  useEffect(() => {
    let last = userIsLooking() ? Date.now() : 0;
    const looked = () => {
      if (!userIsLooking() || Date.now() - last < VIEW_RECHECK_MS) return;
      last = Date.now();
      client.get(board.id, { viewed: true }).then(() => onChangedRef.current()).catch(e => console.warn("[boards] could not record the view", board.id, e));
    };
    const onVisibility = () => { if (document.visibilityState === "visible") looked(); };
    window.addEventListener("focus", looked);
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.removeEventListener("focus", looked); document.removeEventListener("visibilitychange", onVisibility); };
  }, [client, board.id]);
  useEffect(() => { setPreview(null); setHtml(null); setActionError(""); setNotice(""); setConfirmAllow(false); }, [board.id]);

  const run = useCallback(async (work: () => Promise<unknown>, fail: (message: string) => void = setActionError) => {
    setBusy(true); setActionError(""); setNotice("");
    try { await work(); await onChanged(); }
    catch (e) { console.warn("[boards] action failed", e); fail(errorText(e)); }
    finally { setBusy(false); }
  }, [onChanged]);
  const refresh = () => run(() => client.refresh(board.id));
  const openInWindow = async () => {
    setActionError(""); setNotice("");
    try { await onOpenInWindow?.(board.id); }
    catch (e) { console.warn("[boards] open in window failed", e); setActionError(`Could not open the board in a new window: ${errorText(e)}`); }
  };
  const openThread = (id: string) => { if (links) links.openThread(id); else setNotice("Thread links are not available here."); };
  const openBoard = onOpenBoard ?? links?.openBoard;
  const previewMeta = preview == null ? null : board.versions.find(v => v.version === preview);
  const disabledRefresh = busy || status.refreshing;
  const failedThread = board.statusDetail?.thread ?? board.refresh?.error?.thread;
  const unattended = !!board.refresh?.unattended;
  const blockedReason = board.refresh?.unattendedBlocked?.replace(/[.\s]+$/, "") || null;
  const needsApproval = board.status === "refreshing" && !!board.statusDetail?.needsApproval;
  const waitingThread = board.statusDetail?.thread;
  const refreshProject = (board.refresh && projectName?.(board.refresh.project)) || "its project";

  return <section className="board-view" data-desktop={desktop || undefined} data-tone={status.tone} aria-label={board.title}>
    <header className="board-view-header" data-compact={compact || undefined} data-standalone={standalone || undefined} data-tauri-drag-region={standalone || undefined}>
      {!standalone && <Button variant="ghost" size="icon" className="board-tap" aria-label={backLabel} onClick={onBack}>{desktop || sheet ? <X /> : <ArrowLeft />}</Button>}
      {compact ? <>
        <h1 className="board-compact-title">{board.title}</h1>
        <span className="board-compact-status" data-tone={status.tone} role="status">{status.compact}</span>
        <span className="board-header-spacer" />
      </> : <div className="board-view-title">
        <h1>{board.title}</h1>
        <p className="board-status-line" data-tone={status.tone} role="status">
          {status.refreshing && <Loader2 size={13} className="board-spin" aria-hidden="true" />}
          <span className="board-chip">{board.scopeLabel}</span>
          {board.archived && <span className="board-chip">Archived</span>}
          <span>{status.line}</span>
        </p>
      </div>}
      {onChat && <Button variant={chatOpen ? "secondary" : compact ? "ghost" : "outline"} className="board-tap board-chat-button" aria-label="Chat about this board" aria-pressed={!!chatOpen} onClick={onChat}>
        <MessageCircle size={compact ? 18 : 15} aria-hidden="true" /><span className="board-chat-button-label">Chat</span>
      </Button>}
      {board.refreshable && <Button variant={compact ? "ghost" : "outline"} size={compact ? "icon" : undefined} className="board-tap board-refresh" aria-label="Refresh" disabled={disabledRefresh} onClick={() => void refresh()}>
        <RefreshCw size={compact ? 18 : 15} className={status.refreshing ? "board-spin" : undefined} aria-hidden="true" />{!compact && <span className="board-refresh-label">Refresh</span>}
      </Button>}
      {board.refreshable && <Popover open={threadsOpen} onOpenChange={setThreadsOpen}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon" className="board-tap board-threads-button" aria-label={`Threads${threadCount ? ` (${threadCount})` : ""}`} data-attention={threadAttention || undefined}>
            <MessagesSquare size={compact ? 18 : 16} aria-hidden="true" />
            {threadCount > 0 && <span className="board-threads-badge" aria-hidden="true">{threadCount}</span>}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="board-threads-popover" aria-label="Refresh threads">
          <BoardThreadsList threads={board.threads ?? []} now={now} onOpen={id => { setThreadsOpen(false); openThread(id); }} />
        </PopoverContent>
      </Popover>}
      {desktop && !standalone && !board.archived && <Button variant="ghost" size="icon" className="board-tap board-pin" aria-label={pinned ? "Unpin from Home" : "Pin to Home"} title={pinned ? "Unpin from Home" : "Pin to Home"} aria-pressed={pinned} disabled={busy}
        onClick={() => void run(() => pinned ? client.unpinFromDashboard(board.id) : client.pinToDashboard(board.id))}>{pinned ? <PinOff size={16} aria-hidden="true" /> : <Pin size={16} aria-hidden="true" />}</Button>}
      {onOpenInWindow && !standalone && <Button variant="ghost" size="icon" className="board-tap" aria-label="Open in new window" title="Open in new window" onClick={() => void openInWindow()}><AppWindow size={compact ? 18 : 16} aria-hidden="true" /></Button>}
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="board-tap" aria-label="More actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {compact && <>
            <DropdownMenuLabel className="board-menu-info" data-testid="board-menu-info">
              <span>{board.scopeLabel}{board.archived ? " · Archived" : ""}</span>
              <span data-tone={status.tone}>{status.line}</span>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>}
          {compact && board.refreshable && <DropdownMenuItem disabled={disabledRefresh} onSelect={() => void refresh()}><RefreshCw size={14} />{status.refreshing ? "Refreshing…" : "Refresh"}</DropdownMenuItem>}
          <DropdownMenuItem onSelect={() => setVersionsOpen(true)}><History size={14} />Versions</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void run(() => client.action(board.id, board.archived ? "unarchive" : "archive"))}>
            {board.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}{board.archived ? "Unarchive" : "Archive"}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { void navigator.clipboard.writeText(board.link).then(() => setNotice("Link copied"), e => { console.warn("[boards] copy failed", e); setActionError("Could not copy the link."); }); }}><Copy size={14} />Copy link</DropdownMenuItem>
          {board.refreshable && <DropdownMenuCheckboxItem checked={unattended} disabled={busy}
            onCheckedChange={on => { if (on) setConfirmAllow(true); else void run(() => client.action(board.id, "require_approval")); }}>Refresh without asking</DropdownMenuCheckboxItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => setConfirmDelete(true)}><Trash2 size={14} />Delete…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </header>

    {status.banner && <div className="board-banner" role="alert" data-testid="board-failure-banner">
      <AlertTriangle size={18} aria-hidden="true" />
      <div className="board-banner-body">
        <p>{status.banner.text}</p>
        <div className="board-banner-actions">
          {failedThread && <Button variant="outline" size="sm" className="board-tap" onClick={() => openThread(failedThread)}>Open refresh thread</Button>}
          {board.refreshable && <Button variant="outline" size="sm" className="board-tap" disabled={disabledRefresh} onClick={() => void refresh()}>Try again</Button>}
        </div>
      </div>
    </div>}
    {needsApproval && <div className="board-notice" role="status" data-testid="board-approval-notice">
      <ShieldQuestion size={18} aria-hidden="true" />
      <div className="board-banner-body">
        <p>This refresh is waiting for your approval.</p>
        <div className="board-banner-actions">
          {waitingThread && <Button variant="outline" size="sm" className="board-tap" onClick={() => openThread(waitingThread)}>Open refresh thread</Button>}
          {board.refreshable && !unattended && <Button variant="outline" size="sm" className="board-tap" disabled={busy} onClick={() => setConfirmAllow(true)}>Always allow for this board</Button>}
        </div>
      </div>
    </div>}
    {blockedReason && !needsApproval && <div className="board-notice" role="status" data-testid="board-unattended-blocked">
      <ShieldQuestion size={18} aria-hidden="true" />
      <div className="board-banner-body"><p>Refresh runs will ask for approval: {blockedReason}</p></div>
    </div>}
    {actionError && <p className="board-inline-error" role="alert">{actionError}</p>}
    {notice && <p className="board-inline-notice" role="status">{notice}</p>}
    {preview != null && <div className="board-preview-bar" role="status">
      <span>Viewing version {preview}{previewMeta ? ` from ${absoluteTime(previewMeta.at)}` : ""}</span>
      <Button size="sm" className="board-tap" disabled={busy} onClick={() => void run(async () => { await client.action(board.id, "rollback", preview); setPreview(null); })}>Restore this version</Button>
      <Button size="sm" variant="outline" className="board-tap" onClick={() => setPreview(null)}>Back to current</Button>
    </div>}
    {loadError && <p className="board-inline-error" role="alert">Could not load this board: {loadError} <Button variant="link" size="sm" onClick={() => setRetry(n => n + 1)}>Retry</Button></p>}

    <div className="board-view-content" data-stale={status.stale || undefined}>
      {html != null ? <BoardFrame html={html} title={board.title} boardId={board.id} client={client} onOpenThread={links ? links.openThread : undefined} onOpenBoard={openBoard} onEscape={standalone ? undefined : onBack} />
        : !loadError && <div className="board-frame-loading" role="status"><Loader2 className="board-spin" size={18} aria-hidden="true" />Loading board…</div>}
    </div>

    <Dialog open={versionsOpen} onOpenChange={setVersionsOpen}>
      <DialogContent>
        <DialogHeader><DialogTitle>Versions</DialogTitle><DialogDescription>Open an earlier version to preview it. Restoring makes it the current version.</DialogDescription></DialogHeader>
        <ul className="board-versions">
          {[...board.versions].reverse().map(v => <li key={v.version}>
            <span><strong>Version {v.version}{v.version === board.version ? " (current)" : ""}</strong><small>{absoluteTime(v.at)} · {size(v.bytes)}{v.note ? ` · ${v.note}` : ""}</small></span>
            <Button variant="outline" size="sm" className="board-tap" disabled={v.version === board.version ? preview == null : preview === v.version}
              onClick={() => { setPreview(v.version === board.version ? null : v.version); setVersionsOpen(false); }}>{v.version === board.version ? "Current" : "View"}</Button>
          </li>)}
        </ul>
      </DialogContent>
    </Dialog>
    <Dialog open={confirmAllow} onOpenChange={setConfirmAllow}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Let this board refresh without asking?</DialogTitle>
          <DialogDescription>
            Refresh runs for “{board.title}” will run in {refreshProject} without stopping for approval. You can turn this off here at any time.
            {needsApproval && " The run that is waiting now still needs your approval in its thread."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setConfirmAllow(false)}>Cancel</Button>
          <Button disabled={busy} onClick={() => { setConfirmAllow(false); void run(() => client.action(board.id, "allow_unattended")); }}>Allow</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
      <DialogContent>
        <DialogHeader><DialogTitle>Delete “{board.title}”?</DialogTitle><DialogDescription>This removes the board and all its versions. This cannot be undone.</DialogDescription></DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="destructive" disabled={busy} onClick={() => { setConfirmDelete(false); void run(async () => { await client.action(board.id, "delete"); onBack(); }); }}>Delete</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </section>;
}
