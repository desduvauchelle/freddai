import type { ReactNode } from "react";
import type { BoardMeta } from "./boards-api";

/** What a surface (desktop sheet or pane, phone or iPad screen) supplies so a board can show a chat about itself. */
export type BoardChatHost = {
  /** The thread already started about this board (the latest one), or null. */
  threadFor: (boardId: string) => string | null;
  /**
   * Renders the app's real new-thread composer (the same MessageComposer setup the host uses for a new thread in the board's
   * project: dictation, attachments, agent/model/permission controls, drafts) for the chat's empty state. The host's composer
   * launches through `context.submit`; nothing about the composer is re-implemented in the board code.
   */
  renderComposer: (context: BoardComposerContext) => ReactNode;
  /** Opens the thread on its own full screen (phones and iPad); the chat column shows a button for it when set. */
  openFullScreen?: (id: string) => void;
  /**
   * Tells the host which thread a mounted board chat column is showing (null when it shows none or unmounts), so the host keeps that
   * thread's transcript in its snapshot scope. `owner` is unique per mounted column, so several can be open at once.
   */
  watchThread?: (owner: string, id: string | null) => void;
  /** Starts a voice call on this thread, through the same call path the thread's own phone button uses. Omitted when the host cannot call (the button is hidden). */
  startCall?: (id: string) => void | Promise<void>;
  /** True when the thread rendered by `renderThread` already includes its own call control, so the chat header hides its call button while a thread is shown (the empty state keeps it). */
  threadHasCall?: boolean;
  /** Starts the board's chat thread without a typed message (same board context as the composer) and resolves to its id, so a call can begin from the empty state. Without it the empty state shows no call button. */
  launchForCall?: (board: BoardMeta) => Promise<string>;
  /** Renders the conversation of a thread inside the chat column; `close` collapses the chat. */
  renderThread: (id: string, context: { board: BoardMeta; close: () => void }) => ReactNode;
};

export type BoardComposerContext = {
  board: BoardMeta;
  placeholder: string;
  /** True while a launch is in flight: the composer disables itself. */
  busy: boolean;
  /**
   * Runs `launch` (which starts the thread with the composer's own text and choices and resolves to the thread id, with
   * `options.board` set), shows its failure inline in the chat column, and opens the new thread on success.
   * Resolves true when the thread started (clear the draft), false when it failed (keep the draft).
   */
  submit: (launch: () => Promise<string>) => Promise<boolean>;
};

/** The newest thread that was started about this board. */
export function latestBoardThread(sessions: readonly { id: string; board?: string | null; updated: number }[], boardId: string): string | null {
  let best: { id: string; updated: number } | null = null;
  for (const s of sessions) if (s.board === boardId && (!best || s.updated > best.updated)) best = s;
  return best?.id ?? null;
}

/** The project a board chat runs in: the board's own project, else the project its refresh runs in, else Master Chief. Null when there is none. */
export function boardChatProject(board: BoardMeta, chiefProject: string | null | undefined): string | null {
  if (board.scope.kind === "project") return board.scope.id;
  return board.refresh?.project || chiefProject || null;
}
