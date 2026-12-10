import { useCallback, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { BoardView } from "./BoardView";
import { desktopBoardsClient, errorText, openBoardWindow, useBoards } from "./boards-api";
import { ThreadLinksContext, type ThreadLinks } from "../conversation/ThreadLinksContext";
import { useNativeDragRegions } from "../desktop/native-drag-regions";
import { useTheme } from "../desktop/use-theme";
import "../workspace.css";
import "../desktop/desktop.css";
import "../desktop/themes.css";
import "../desktop/themes-tweakcn.css";
import "./boards.css";

/** The whole content of a standalone board window (`index.html?board=<id>`): that one board, live, and nothing else. */
export function BoardWindow({ boardId }: { boardId: string }) {
  useTheme();
  useNativeDragRegions();
  const state = useBoards(desktopBoardsClient, { active: true });
  const [error, setError] = useState("");
  const board = state.boards.find(b => b.id === boardId);

  const attempt = useCallback((what: string, work: () => Promise<unknown>) => {
    setError("");
    work().catch(e => { console.error(JSON.stringify({ event: "board_window.action_failed", what, board: boardId, error: errorText(e) })); setError(`${what}: ${errorText(e)}`); });
  }, [boardId]);
  // Links inside the board open their target in its own window, since this window has no sidebar to navigate.
  const links = useMemo<ThreadLinks>(() => ({
    openThread: id => attempt("Could not open the thread", () => invoke("open_thread_window", { session: id })),
    threadInfo: () => undefined,
    openBoard: id => attempt("Could not open the board", () => openBoardWindow(id)),
    boardInfo: id => { const b = state.boards.find(x => x.id === id); return b && { title: b.title, status: b.status }; },
  }), [attempt, state.boards]);
  const close = useCallback(() => attempt("Could not close the window", () => getCurrentWindow().close()), [attempt]);
  const mac = /Mac/.test(navigator.platform);

  return <div className={`dev-app native-workspace board-window${mac ? " native-macos" : ""}`}>
    {error && <p className="board-inline-error board-window-error" role="alert">{error}</p>}
    {board ? <ThreadLinksContext.Provider value={links}>
      <BoardView key={board.id} board={board} client={desktopBoardsClient} desktop standalone onBack={close} onChanged={state.reload} />
    </ThreadLinksContext.Provider>
      : <section className="board-view" data-desktop aria-label="Board">
        <header className="board-view-header" data-standalone data-tauri-drag-region><div className="board-view-title"><h1>Board</h1></div></header>
        <div className="boards-body">
          {state.unavailable ? <p className="board-inline-error" role="alert">Boards are unavailable until Freddai finishes updating.</p>
            : state.error ? <p className="board-inline-error" role="alert">Could not load this board: {state.error}</p>
            : state.loaded ? <p className="board-inline-error" role="alert">This board no longer exists.</p>
            : <p className="boards-empty" role="status">Loading board…</p>}
        </div>
      </section>}
  </div>;
}
