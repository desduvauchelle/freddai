import { ArrowLeft, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { BoardsHub, type BoardsFilter } from "./BoardsHub";
import { BoardView } from "./BoardView";
import { BoardChatSplit } from "./BoardChatSplit";
import type { BoardChatHost } from "./board-chat";
import type { BoardsClient, BoardsState } from "./boards-api";
import "./boards.css";

type Props = {
  state: BoardsState; client: BoardsClient;
  /** Restricts the hub to one project's or workspace's boards. */
  filter?: BoardsFilter;
  title?: string;
  /** The open board, or none to show the hub. */
  boardId?: string | null;
  /** Whether the hub sits behind the board, so the board's back button returns to it instead of closing the surface. */
  hub?: boolean;
  onOpenBoard: (id: string | null) => void;
  onClose: () => void;
  desktop?: boolean;
  /** Rendered inside a bottom sheet: the board's leave button is a Close X. */
  sheet?: boolean;
  /** Resolves a project id to its name (the "refresh without asking" confirmation names the project). */
  projectName?: (id: string) => string | undefined;
  /** Opens the board in its own native window (Mac only). */
  onOpenInWindow?: (id: string) => Promise<unknown>;
  /** Adds a Chat button to each board that opens a chat about it beside (or switched with) the board. */
  chat?: BoardChatHost;
  /** Panel width from which the chat sits beside the board (default: BOARD_CHAT_WIDE_AT). */
  chatWideAt?: number;
};

/** The hub or one board in the main area of the Mac and the full-screen Boards screen of the companion. */
export function BoardsSurface({ state, client, filter, title = "Boards", boardId, hub = true, onOpenBoard, onClose, desktop, sheet, projectName, onOpenInWindow, chat, chatWideAt }: Props) {
  const board = boardId ? state.boards.find(p => p.id === boardId) : undefined;
  if (boardId) {
    const back = hub ? () => onOpenBoard(null) : onClose;
    if (board) {
      const view = (extra?: { onChat: () => void; chatOpen: boolean }) => <BoardView key={board.id} board={board} client={client} desktop={desktop} sheet={sheet} projectName={projectName} onOpenInWindow={onOpenInWindow} onBack={back} onChanged={state.reload} onOpenBoard={id => onOpenBoard(id)} backLabel={hub ? "Back to boards" : "Close"} onChat={extra?.onChat} chatOpen={extra?.chatOpen} />;
      return chat ? <BoardChatSplit key={board.id} board={board} host={chat} renderBoard={view} wideAt={chatWideAt} /> : view();
    }
    return <section className="board-view" data-desktop={desktop || undefined} aria-label="Board">
      <header className="board-view-header"><Button variant="ghost" size="icon" className="board-tap" aria-label="Back" onClick={back}>{desktop ? <X /> : <ArrowLeft />}</Button><div className="board-view-title"><h1>Board</h1></div></header>
      <div className="boards-body"><p className={state.loaded ? "board-inline-error" : "boards-empty"} role={state.loaded ? "alert" : "status"}>{state.loaded ? "This board no longer exists." : "Loading board…"}</p></div>
    </section>;
  }
  return <section className="board-view boards-screen" data-desktop={desktop || undefined} aria-label={title}>
    <header className="board-view-header">
      <Button variant="ghost" size="icon" className="board-tap" aria-label={desktop ? "Close boards" : "Back"} onClick={onClose}>{desktop ? <X /> : <ArrowLeft />}</Button>
      <div className="board-view-title"><h1>{title}</h1></div>
    </header>
    <div className="boards-body"><BoardsHub boards={state.boards} error={state.error} loaded={state.loaded} onRetry={() => void state.reload()} onOpen={id => onOpenBoard(id)} filter={filter} desktop={desktop} /></div>
  </section>;
}
