import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@freddai/shared/agent/transport";
import { isTauri } from "@tauri-apps/api/core";
import type { Note, NoteHistoryEntry } from "../types";
import { HostRetryCancelled, useReloadOnResume, withHostRetry } from "../host-retry";

export type { Note, NoteHistoryEntry };
export type NoteWithHistory = Note & { history: NoteHistoryEntry[] };

/** The host's `scout_notes::Note` as serialized (serde camelCase). Pinned by fixtures/host-note.json, which a Rust test also checks. */
export interface RawNote {
  id: string; title: string; bucketId: string; stepId: string; workspaceId?: string | null; markdown: string; updatedAt: number; updatedBy?: string | null; readAt?: number | null; threadId?: string | null;
  history?: { at: number; markdown: string; proposalId?: string | null }[];
}

export const toNote = (r: RawNote): Note => ({
  id: r.id, title: r.title, bucketId: r.bucketId, stepId: r.stepId, ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
  markdown: r.markdown ?? "", updatedAt: r.updatedAt, ...(r.updatedBy ? { updatedBy: r.updatedBy } : {}),
  ...(r.readAt ? { readAt: r.readAt } : {}),
  ...(r.threadId ? { threadId: r.threadId } : {}),
});

/** A note is unread when it changed after the user last saw it. */
export const isNoteUnread = (n: Note): boolean => n.updatedAt > (n.readAt ?? 0);
export const toNoteWithHistory = (r: RawNote): NoteWithHistory => ({
  ...toNote(r),
  history: (r.history ?? []).map(h => ({ at: h.at, markdown: h.markdown, ...(h.proposalId ? { proposalId: h.proposalId } : {}) })),
});

/** Host errors arrive as thrown strings. */
export const noteErrorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface NotesApi {
  list(): Promise<Note[]>;
  get(id: string): Promise<NoteWithHistory>;
  restore(id: string, at: number): Promise<Note>;
  markRead(id: string): Promise<Note>;
  /** Binds the notepad's chat thread so the chat survives a restart. */
  setThread(noteId: string, threadId: string): Promise<Note>;
}

export const tauriNotesApi: NotesApi = {
  list: async () => (await invoke<{ notes: RawNote[] }>("scout_notes_list", { params: {} })).notes.map(toNote),
  get: async id => toNoteWithHistory(await invoke<RawNote>("scout_notes_get", { params: { id } })),
  restore: async (id, at) => toNote(await invoke<RawNote>("scout_notes_restore", { params: { id, at } })),
  markRead: async id => toNote(await invoke<RawNote>("scout_notes_mark_read", { params: { id } })),
  setThread: async (noteId, threadId) => toNote(await invoke<RawNote>("scout_notes_set_thread", { params: { noteId, threadId } })),
};

export interface ScoutNotes {
  notes: Note[];
  error?: string;
  /** The host is briefly unavailable and the load is being retried; `error` stays empty meanwhile. */
  retrying: boolean;
  /** True until the first load has finished (success or final failure). */
  loaded: boolean;
  reload: () => Promise<void>;
  /** Optimistically marks the note read, then tells the host; rolls back and sets `error` if the host call fails. */
  markRead: (id: string) => Promise<void>;
}

/** Loads the notes on mount and on `reload()`. Only talks to the host inside Tauri (and never for sample data); otherwise it is empty. */
export function useScoutNotes(opts: { enabled?: boolean; api?: NotesApi } = {}): ScoutNotes {
  const api = opts.api ?? tauriNotesApi;
  const enabled = (opts.enabled ?? true) && (!!opts.api || isTauri());
  const [notes, setNotes] = useState<Note[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [retrying, setRetrying] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const notesRef = useRef<Note[]>([]);
  notesRef.current = notes;
  const alive = useRef(true);
  const run = useRef<AbortController | undefined>(undefined);
  useEffect(() => { alive.current = true; return () => { alive.current = false; run.current?.abort(); }; }, []);
  const reload = useCallback(async () => {
    run.current?.abort();
    if (!enabled) { setNotes([]); return; }
    const ctl = new AbortController();
    run.current = ctl;
    try {
      const list = await withHostRetry("scout_notes_list", () => api.list(), { signal: ctl.signal, onRetrying: () => { if (alive.current) setRetrying(true); } });
      if (!alive.current || ctl.signal.aborted) return;
      setNotes(list); setError(undefined); setRetrying(false); setLoaded(true);
    } catch (e) {
      if (e instanceof HostRetryCancelled || !alive.current || ctl.signal.aborted) return;
      console.error("scout-notes.list_failed", { message: noteErrorText(e) });
      setError(noteErrorText(e)); setRetrying(false); setLoaded(true);
    }
  }, [api, enabled]);
  useEffect(() => { void reload(); }, [reload]);
  useReloadOnResume(!!error, () => { void reload(); });
  const markRead = useCallback(async (id: string) => {
    const cur = notesRef.current.find(n => n.id === id);
    if (!cur || !isNoteUnread(cur)) return;
    const seen = cur.updatedAt;
    const prevRead = cur.readAt;
    setNotes(ns => ns.map(n => (n.id === id ? { ...n, readAt: Math.max(n.readAt ?? 0, seen) } : n)));
    try {
      await api.markRead(id);
    } catch (e) {
      console.error("scout-notes.mark_read_failed", { id, message: noteErrorText(e) });
      if (!alive.current) return;
      setNotes(ns => ns.map(n => {
        if (n.id !== id || n.readAt !== Math.max(prevRead ?? 0, seen)) return n;
        const { readAt: _drop, ...rest } = n;
        return prevRead === undefined ? rest : { ...rest, readAt: prevRead };
      }));
      setError(`Could not mark the note read: ${noteErrorText(e)}`);
    }
  }, [api]);
  return useMemo(() => ({ notes: enabled ? notes : [], error, retrying, loaded, reload, markRead }), [notes, enabled, error, retrying, loaded, reload, markRead]);
}
