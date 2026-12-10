import { useEffect, useRef, useState } from "react";
import { useVisiblePoll } from "../../../hooks/use-visible-poll";
import { ChevronDown, ChevronRight, StickyNote, X } from "lucide-react";
import type { Note, NoteHistoryEntry } from "../types";
import type { ItemChatConfig } from "../item/ItemChat";
import { relTime } from "../overview/overview-model";
import { noteErrorText, type NotesApi } from "./notes-api";
import { NoteChat } from "./NoteChat";
import { NoteMarkdown } from "./markdown";
import "../item/item.css";
import "./notes.css";

export interface NoteThreadPanelProps {
  note: Note;
  workspaceName?: string;
  bucketName?: string;
  now: number;
  api: NotesApi;
  chat: ItemChatConfig;
  readOnly?: boolean;
  onClose: () => void;
  onOpenBucket?: (bucketId: string) => void;
  /** Called with the restored / linked note so the caller can refresh its list. */
  onRestored?: (note: Note) => void;
  onThreadLinked?: (note: Note) => void;
  /** Refetch the notes list: while the agent works, when it finishes and when the window regains focus. */
  onRefresh?: () => void;
  onOpenLink?: (url: string) => void;
}

const dateText = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const POLL_MS = 2500;

/** Notepad split view, laid out like ItemThreadPanel: the note on the left, a chat that edits it on the right. */
export function NoteThreadPanel({ note: initial, workspaceName, bucketName, now, api, chat, readOnly, onClose, onOpenBucket, onRestored, onThreadLinked, onRefresh, onOpenLink }: NoteThreadPanelProps) {
  const [note, setNote] = useState<Note>(initial);
  const [history, setHistory] = useState<NoteHistoryEntry[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;
  const wasBusy = useRef(false);

  useEffect(() => { rootRef.current?.focus(); }, []);
  useEffect(() => { setNote(initial); }, [initial]);
  useEffect(() => {
    let live = true;
    api.get(initial.id).then(n => { if (live) { setHistory(n.history); setNote(cur => ({ ...cur, ...n, history: undefined } as Note)); setError(undefined); } },
      e => { console.error("scout-notes.get_failed", { id: initial.id, message: noteErrorText(e) }); if (live) setError(noteErrorText(e)); });
    return () => { live = false; };
  }, [api, initial.id, initial.updatedAt]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // Live left pane: the agent edits the note through the host, so refetch on focus, while it works, and once it finishes.
  useEffect(() => {
    const onFocus = () => refresh.current?.();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    if (agentBusy) wasBusy.current = true;
    else if (wasBusy.current) { wasBusy.current = false; refresh.current?.(); }
  }, [agentBusy]);
  useVisiblePoll(() => refresh.current?.(), POLL_MS, { enabled: agentBusy });

  const restore = async (at: number) => {
    setBusy(true);
    try {
      const restored = await api.restore(note.id, at);
      setNote(restored); setConfirming(undefined); setError(undefined);
      onRestored?.(restored);
      api.get(note.id).then(n => setHistory(n.history), e => setError(noteErrorText(e)));
    } catch (e) {
      console.error("scout-notes.restore_failed", { id: note.id, at, message: noteErrorText(e) });
      setError(noteErrorText(e));
    } finally { setBusy(false); }
  };

  return (
    <div className="sit-overlay" data-testid="note-thread-overlay">
      <div className="sit-backdrop" data-testid="note-thread-backdrop" onClick={onClose} aria-hidden="true" />
      <div className="sit-panel" role="dialog" aria-label={`Note ${note.title}`} tabIndex={-1} ref={rootRef}>
        <div className="sit-topbar">
          <span className="sit-grow" />
          <button type="button" className="sit-icon-btn" aria-label="Close note" onClick={onClose}><X size={16} aria-hidden="true" /></button>
        </div>
        <div className="sit-cols">
          <section className="sit-left" aria-label="Notepad">
            <header className="sit-head">
              <div className="sit-line1">
                <StickyNote size={16} aria-hidden="true" className="sit-type-icon" />
                <h2 title={note.title}>{note.title}</h2>
              </div>
              <p className="sit-muted scout-note-meta">
                {workspaceName && <span>{workspaceName} · </span>}Updated {relTime(note.updatedAt, now)}{bucketName ? <> by {bucketName}</> : null}
                {onOpenBucket && <> · <button type="button" className="scout-note-link" onClick={() => onOpenBucket(note.bucketId)}>Open bucket{bucketName ? ` · ${bucketName}` : ""}</button></>}
              </p>
            </header>
            <div className="sit-left-scroll" data-testid="note-left-scroll">
              {error && <p className="scout-note-error" role="alert">{error}</p>}
              {note.markdown.trim() ? <NoteMarkdown markdown={note.markdown} onLink={onOpenLink} /> : <p className="scout-note-empty">This note is empty.</p>}
              <section className="scout-note-history">
                <button type="button" className="scout-note-history-toggle" aria-expanded={open} onClick={() => setOpen(o => !o)}>
                  {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}History{history.length > 0 && <span className="scout-note-count">{history.length}</span>}
                </button>
                {open && (history.length === 0 ? <p className="scout-note-empty">No earlier versions.</p> : (
                  <ul className="scout-note-history-list">
                    {history.map(h => (
                      <li key={h.at} data-testid={`note-history-${h.at}`}>
                        <span>{dateText(h.at)}</span>
                        {readOnly ? null : confirming === h.at ? (
                          <span className="scout-note-confirm">
                            <span>Replace the current note?</span>
                            <button type="button" className="scout-note-btn scout-note-btn-primary" disabled={busy} onClick={() => void restore(h.at)}>{busy ? "Restoring…" : "Confirm"}</button>
                            <button type="button" className="scout-note-btn" disabled={busy} onClick={() => setConfirming(undefined)}>Cancel</button>
                          </span>
                        ) : <button type="button" className="scout-note-btn" aria-label={`Restore version from ${dateText(h.at)}`} onClick={() => setConfirming(h.at)}>Restore</button>}
                      </li>
                    ))}
                  </ul>
                ))}
              </section>
            </div>
          </section>
          <section className="sit-right" aria-label="Chat">
            <div className="sit-right-head"><b>Chat</b><span className="sit-muted">Edits this notepad</span></div>
            <NoteChat key={note.id} note={note} chat={chat} setThread={api.setThread} onLinked={n => { setNote(cur => ({ ...cur, threadId: n.threadId })); onThreadLinked?.(n); }} onBusyChange={setAgentBusy} />
          </section>
        </div>
      </div>
    </div>
  );
}
