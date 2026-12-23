import { createContext, useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@freddai/ui/components/sheet";
import { innerPopupOpen } from "./innerPopup";

export const ThreadSheetLayout = createContext<{ setPreview: (visible: boolean) => void; resizing: boolean } | null>(null);
const widthKey = 'freddai.thread-sheet.width.v1';
const defaultWidth = 760;

/**
 * Right-hand sheet that shows one thread over whatever page is open; the page underneath is never touched.
 * One instance stays mounted while a sheet is showing and swaps content when `threadId` changes, so switching threads never
 * tears down and re-registers the Radix dialog layer.
 *
 * Dismissal (Escape, overlay click, close button) goes straight through Radix `onOpenChange`; measured headless in the dev app, it
 * closes reliably for a sheet opened after an earlier one (plain Dialog, no workaround). An earlier "sheet ignores Escape" repro was an
 * artifact of the diagnostic harness wrapping `addEventListener` for capture listeners without a matching `removeEventListener`, which
 * leaked every previous layer's Escape handler. The only extra rule is that Escape belongs to a non-Radix popup (composer autocomplete,
 * combobox) while one is open.
 */
export function ThreadSheet({ threadId, children, onClose, kind = "thread", stepBack, returnFocus, callIndicator }: {
  /** Identity of what the sheet shows (a thread id, or a board-sheet key); changing it swaps the content in place. */
  threadId: string;
  /** `project` hosts the project settings form. `board` hosts an agent-built Board (or the Boards hub) in the same sheet: same slide-in, width and dismissal. */
  kind?: "thread" | "board" | "project";
  /** Escape first offers a step back (e.g. board to hub); return true when it was handled and the sheet must stay open. */
  stepBack?: () => boolean;
  /** The element that opened a `board` sheet; focus goes back to it on close (a modal with no Radix trigger restores nothing on its own). */
  returnFocus?: () => HTMLElement | null;
  callIndicator?: ReactNode;
  /** The rendered conversation; its header carries the "Open as page" / "Open in new window" / close buttons. */
  children: (requestClose: () => void) => ReactNode;
  onClose: () => void;
}) {
  const [width, setWidth] = useState(() => {
    try { const saved = Number(localStorage.getItem(widthKey)); return Number.isFinite(saved) && saved >= 420 ? saved : defaultWidth; }
    catch { return defaultWidth; }
  });
  const [preview, setPreview] = useState(false);
  const [viewport, setViewport] = useState(window.innerWidth);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  useEffect(() => {
    const update = () => setViewport(window.innerWidth);
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const maximum = Math.floor(viewport * .96);
  const minimum = Math.min(preview ? 900 : 420, maximum);
  const expanded = preview ? 480 : 0;
  const actualWidth = Math.max(minimum, Math.min(maximum, width + expanded));
  const changeWidth = (value: number) => {
    const next = Math.max(minimum, Math.min(maximum, value));
    // The preview allowance is temporary; closing it restores the conversation width.
    const preferred = Math.max(420, next - expanded);
    setWidth(preferred);
    try { localStorage.setItem(widthKey, String(preferred)); } catch { /* Optional preference. */ }
  };
  const [visible, setVisible] = useState(true);
  const [shownId, setShownId] = useState(threadId);
  // Switching threads while the sheet is open (or mid-exit) re-opens it on the new thread; the effect below then drops any pending close timer.
  if (shownId !== threadId) { setShownId(threadId); setVisible(true); }
  const finishClose = useEffectEvent(onClose);
  // Keep the portal mounted for the sheet exit (--surface-exit 220ms in ui styles.css, plus 40ms slack; keep the two in sync); the timer also completes dismissal in a backgrounded webview.
  useEffect(() => {
    if (visible) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => finishClose(), reduced ? 0 : 260);
    return () => window.clearTimeout(timer);
  }, [visible]);
  const requestClose = () => setVisible(false);
  const project = kind === "project";
  const board = kind === "board" || project; // project settings behave like a board sheet: no composer, focus returns to the opener
  const label = project ? "Project settings" : board ? "Board" : "Thread";
  return <Sheet open={visible} onOpenChange={open => { if (!open) setVisible(false); }}>
    <SheetContent side="right" showCloseButton={false} aria-label={label} aria-describedby={undefined} data-testid={project ? "project-sheet" : board ? "board-sheet" : "thread-sheet"} data-thread-id={board ? undefined : threadId}
      className="project-sheet thread-sheet native-workspace gap-0 p-0 sm:max-w-none"
      style={{ width: actualWidth, maxWidth: "96vw" }}
      onOpenAutoFocus={e => {
        if (board) { const lead = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(project ? "input" : ".board-view-header button"); if (lead) { e.preventDefault(); lead.focus(); } return; }
        const composer = (e.currentTarget as HTMLElement | null)?.querySelector<HTMLTextAreaElement>(".chat-composer textarea"); if (composer) { e.preventDefault(); composer.focus(); } }}
      onCloseAutoFocus={e => { if (!board || !returnFocus) return; const opener = returnFocus(); if (opener?.isConnected) { e.preventDefault(); opener.focus({ preventScroll: true }); } }}
      onEscapeKeyDown={e => { if (innerPopupOpen(document) || stepBack?.()) e.preventDefault(); /* the open popup (or the step back) consumes this Escape */ }}>
      <div className="thread-sheet-resizer" role="separator" aria-label={project ? "Resize settings" : board ? "Resize board" : "Resize conversation"} aria-orientation="vertical" aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={actualWidth} tabIndex={0}
        onPointerDown={e => {
          if (e.button !== 0) return;
          e.preventDefault(); setResizing(true);
          drag.current = { pointer: e.pointerId, x: e.clientX, width: actualWidth };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => { const start = drag.current; if (start?.pointer === e.pointerId) changeWidth(start.width + start.x - e.clientX); }}
        onPointerUp={e => { drag.current = null; setResizing(false); e.currentTarget.releasePointerCapture(e.pointerId); }}
        onPointerCancel={() => { drag.current = null; setResizing(false); }}
        onLostPointerCapture={() => { drag.current = null; setResizing(false); }}
        onDoubleClick={() => changeWidth(defaultWidth + expanded)}
        onKeyDown={e => {
          const next = e.key === 'ArrowLeft' ? actualWidth + 24 : e.key === 'ArrowRight' ? actualWidth - 24 : e.key === 'Home' ? minimum : e.key === 'End' ? maximum : null;
          if (next !== null) { e.preventDefault(); changeWidth(next); }
        }} />
      <SheetTitle className="sr-only">{label}</SheetTitle>
      <SheetDescription className="sr-only">{project ? "Edit this project" : board ? "Agent-built board" : "Conversation"}</SheetDescription>
      {callIndicator && <div className="thread-sheet-call-return">{callIndicator}</div>}
      <ThreadSheetLayout.Provider value={{ setPreview, resizing }}><div key={threadId} className="thread-sheet-body flex min-h-0 flex-1 flex-col">{children(requestClose)}</div></ThreadSheetLayout.Provider>
    </SheetContent>
  </Sheet>;
}
