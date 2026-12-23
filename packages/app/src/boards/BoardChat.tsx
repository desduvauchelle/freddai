import { useEffect, useId, useRef, useState } from "react";
import { Maximize2, Phone, Plus, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { errorText, type BoardMeta } from "./boards-api";
import type { BoardChatHost } from "./board-chat";
import "./boards-chat.css";

/** The chat column of a board: the board's thread when one exists, otherwise an empty state with a composer that starts it. */
export function BoardChat({ board, host, threadId, onLaunched, onNewChat, onClose }: {
  board: BoardMeta; host: BoardChatHost;
  /** The thread to show, or null for the empty state. */
  threadId: string | null;
  onLaunched: (id: string) => void;
  onNewChat: () => void;
  onClose: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [calling, setCalling] = useState(false);
  const [error, setError] = useState("");
  const owner = useId();
  // A thread launched from this column's composer, watched at once so its first message reconciles before the parent passes it back as `threadId`.
  const [launched, setLaunched] = useState<string | null>(null);
  const shown = threadId ?? launched;
  // The host object is rebuilt on every render of its app, so the callback is read through a ref: the effect re-runs only when the shown thread changes.
  const watch = useRef(host.watchThread);
  watch.current = host.watchThread;
  useEffect(() => {
    watch.current?.(owner, shown);
    return () => watch.current?.(owner, null);
  }, [owner, shown]);

  async function submit(launch: () => Promise<string>): Promise<boolean> {
    if (sending) return false;
    setSending(true); setError("");
    try {
      const id = await launch();
      setLaunched(id);
      onLaunched(id);
      return true;
    } catch (e) {
      console.error(JSON.stringify({ event: "board_chat.launch_failed", board: board.id, scope: board.scope.kind, error: errorText(e) }));
      setError(`Could not start the chat: ${errorText(e)}`);
      return false;
    } finally { setSending(false); }
  }

  /** Starts a voice call on the board's thread; with no thread yet the host launches one first (so the call has the board's context). */
  async function startCall() {
    if (sending || calling || !host.startCall) return;
    setCalling(true); setError("");
    let id = shown;
    try {
      if (!id) {
        if (!host.launchForCall) throw new Error("This device cannot start a call from here.");
        id = await host.launchForCall(board);
        setLaunched(id);
        onLaunched(id);
      }
      await host.startCall(id);
    } catch (e) {
      console.error(JSON.stringify({ event: "board_chat.call_failed", board: board.id, scope: board.scope.kind, thread: id, error: errorText(e) }));
      setError(`Could not start the call: ${errorText(e)}`);
    } finally { setCalling(false); }
  }
  const canCall = !!host.startCall && (!!shown || !!host.launchForCall);

  return <section className="board-chat" aria-label="Board chat" data-testid="board-chat">
    <header className="board-chat-header">
      <h2>{threadId ? "Chat about this board" : `Chat about ${board.title}`}</h2>
      {canCall && !(shown && host.threadHasCall) && <Button variant="ghost" size="icon" className="board-tap" aria-label="Start a call" disabled={sending || calling} onClick={() => void startCall()}><Phone size={16} aria-hidden="true" /></Button>}
      {threadId && host.openFullScreen && <Button variant="ghost" size="sm" className="board-tap" onClick={() => host.openFullScreen!(threadId)}><Maximize2 size={14} aria-hidden="true" />Open full screen</Button>}
      {threadId && <Button variant="ghost" size="sm" className="board-tap board-chat-new" onClick={() => { setLaunched(null); setError(""); onNewChat(); }}><Plus size={14} aria-hidden="true" />New chat</Button>}
      {!threadId && <Button variant="ghost" size="icon" className="board-tap" aria-label="Close chat" onClick={onClose}><X size={16} aria-hidden="true" /></Button>}
    </header>
    {threadId && error && <p className="board-inline-error" role="alert">{error}</p>}
    {threadId ? <div className="board-chat-thread">{host.renderThread(threadId, { board, close: onClose })}</div>
      : <div className="board-chat-empty">
        <div className="board-chat-intro">
          <p className="board-chat-hint">Ask about what this board shows, or ask Freddy to update or fix it.</p>
        </div>
        {error && <p className="board-inline-error" role="alert">{error}</p>}
        {host.renderComposer({ board, placeholder: "Ask about this board…", busy: sending, submit })}
      </div>}
  </section>;
}
