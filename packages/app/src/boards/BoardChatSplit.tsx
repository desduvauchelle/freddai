import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ThreadSheetLayout } from "../desktop/ThreadSheet";
import { BoardChat } from "./BoardChat";
import type { BoardChatHost } from "./board-chat";
import type { BoardMeta } from "./boards-api";
import "./boards-chat.css";

/** Panel width from which the board and its chat sit side by side. */
export const BOARD_CHAT_WIDE_AT = 880;
/** The board column never gets narrower than this beside the chat; below it the split uses tabs. Mirrors `min-width` in boards-chat.css. */
export const BOARD_MIN_WIDTH = 420;
/** Chat panel width beside the board: clamp(380px, 36%, 420px) in boards-chat.css (1px border included in the flex-basis). */
export const chatPanelWidth = (total: number) => Math.min(420, Math.max(380, total * 0.36));
/**
 * Side by side only when the panel is at least `wideAt` AND the board still has BOARD_MIN_WIDTH after the chat takes its share.
 * Pure function of the split's own measured width, and that width does not depend on the layout chosen (tabs and side by side both fill the
 * same root), so the choice cannot oscillate (no hysteresis needed).
 */
export const fitsSideBySide = (width: number, wideAt: number) => width >= wideAt && width - chatPanelWidth(width) >= BOARD_MIN_WIDTH;

/**
 * Lays a board and a chat about it in one panel. Wide panels show them side by side; narrow ones show a
 * Board | Chat switch with one view at a time. The board stays mounted either way, so switching never reloads it.
 */
export function BoardChatSplit({ board, host, renderBoard, wideAt = BOARD_CHAT_WIDE_AT }: {
  board: BoardMeta; host: BoardChatHost;
  /** Renders the board; `onChat` is the header's Chat button and `chatOpen` its pressed state. */
  renderBoard: (chat: { onChat: () => void; chatOpen: boolean }) => ReactNode;
  wideAt?: number;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"board" | "chat">("chat");
  const [created, setCreated] = useState<string | null>(null);
  const [fresh, setFresh] = useState(false);
  const [width, setWidth] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const wide = fitsSideBySide(width, wideAt);
  const sheet = useContext(ThreadSheetLayout);
  const setSheetPreview = sheet?.setPreview;

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    setWidth(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => { const entry = entries[entries.length - 1]; if (entry) setWidth(entry.contentRect.width); });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // In the board sheet, an open chat asks the sheet for the extra width it has for a side panel.
  useEffect(() => { setSheetPreview?.(open); return () => setSheetPreview?.(false); }, [open, setSheetPreview]);

  const threadId = created ?? (fresh ? null : host.threadFor(board.id));
  const onChat = () => {
    if (!open) { setOpen(true); setTab("chat"); return; }
    if (!wide && tab === "board") { setTab("chat"); return; }
    setOpen(false);
  };
  const showBoard = !open || wide || tab === "board";
  const showChat = open && (wide || tab === "chat");

  return <div ref={root} className="board-chat-split" data-open={open || undefined} data-layout={wide ? "wide" : "narrow"} data-testid="board-chat-split">
    {open && !wide && <div className="board-chat-tabs" role="tablist" aria-label="Board and chat">
      <button type="button" role="tab" id="board-chat-tab-board" aria-selected={tab === "board"} aria-controls="board-chat-panel-board" onClick={() => setTab("board")}>Board</button>
      <button type="button" role="tab" id="board-chat-tab-chat" aria-selected={tab === "chat"} aria-controls="board-chat-panel-chat" onClick={() => setTab("chat")}>Chat</button>
    </div>}
    <div className="board-chat-board" id="board-chat-panel-board" role={open && !wide ? "tabpanel" : undefined} aria-labelledby={open && !wide ? "board-chat-tab-board" : undefined} hidden={!showBoard}>
      {renderBoard({ onChat, chatOpen: open })}
    </div>
    {open && <div className="board-chat-panel" id="board-chat-panel-chat" role={!wide ? "tabpanel" : undefined} aria-labelledby={!wide ? "board-chat-tab-chat" : undefined} hidden={!showChat}>
      <BoardChat board={board} host={host} threadId={threadId}
        onLaunched={id => { setCreated(id); setFresh(false); }}
        onNewChat={() => { setCreated(null); setFresh(true); }}
        onClose={() => setOpen(false)} />
    </div>}
  </div>;
}
