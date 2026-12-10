import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

export const AUTOSAVE_MS = 800;
export const POLL_MS = 1500;
export type MarkdownFileError = { op: 'read' | 'write'; code: string; message: string };
export type SaveStatus = 'saved' | 'saving' | 'dirty';
type ReadResult = { path: string; text?: string; mtime: number; size: number; unchanged?: boolean };
type WriteResult = { mtime: number; size: number };

function errorInfo(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  return { code: /^(markdown_[a-z_]+)/.exec(message)?.[1] ?? 'unknown', message };
}

/**
 * Read / poll / autosave / conflict state machine for one Markdown file.
 * Never discards unsaved text: a disk change while dirty raises `conflict` and stops autosave until resolved.
 */
export function useMarkdownFile(threadId: string, href: string, live: boolean) {
  const [text, setTextState] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [path, setPath] = useState('');
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<MarkdownFileError | null>(null);
  const [revision, setRevision] = useState(0); // bumps when text is replaced from disk
  const textRef = useRef('');
  const mtime = useRef<number | undefined>(undefined);
  const dirty = useRef(false);
  const conflicted = useRef(false);
  const writing = useRef(false);
  const reading = useRef(false);
  const writeSeq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);
  const args = useCallback(() => ({ thread: threadId, href }), [threadId, href]);

  const fail = useCallback((op: 'read' | 'write', e: unknown) => {
    const info = errorInfo(e);
    console.error(JSON.stringify({ event: 'markdown_panel_error', op, href, error: info.message }));
    if (alive.current) setError({ op, ...info });
    return info;
  }, [href]);
  const flag = (value: boolean) => { conflicted.current = value; setConflict(value); };
  const adopt = (r: ReadResult) => {
    textRef.current = r.text ?? '';
    mtime.current = r.mtime;
    dirty.current = false;
    setTextState(textRef.current); setPath(r.path); setStatus('saved'); setRevision(n => n + 1);
  };

  /** Full read (no `known`): initial load, "Load disk version", and retry before anything has loaded. */
  const load = useCallback(async () => {
    reading.current = true;
    const seq = writeSeq.current;
    try {
      const r = await invoke<ReadResult>('markdown_file_read', args());
      if (!alive.current || seq !== writeSeq.current) return;
      adopt(r); flag(false); setError(null); setLoaded(true);
    } catch (e) { fail('read', e); }
    finally { reading.current = false; }
  }, [args, fail]);

  const poll = useCallback(async () => {
    if (reading.current || writing.current || conflicted.current || mtime.current === undefined) return;
    reading.current = true;
    const seq = writeSeq.current;
    try {
      const r = await invoke<ReadResult>('markdown_file_read', { ...args(), known: mtime.current });
      if (!alive.current || seq !== writeSeq.current || writing.current) return; // our own write raced this read
      setError(prev => (prev?.op === 'read' ? null : prev));
      if (r.unchanged || r.text === undefined || r.mtime === mtime.current) return;
      if (dirty.current) flag(true); else adopt(r);
    } catch (e) { fail('read', e); }
    finally { reading.current = false; }
  }, [args, fail]);

  const save = useCallback(async (overwrite = false) => {
    clearTimeout(timer.current);
    if (!dirty.current || writing.current || (conflicted.current && !overwrite) || mtime.current === undefined) return;
    writing.current = true; writeSeq.current++;
    const sent = textRef.current;
    if (alive.current) setStatus('saving');
    try {
      const r = await invoke<WriteResult>('markdown_file_write', overwrite ? { ...args(), text: sent } : { ...args(), text: sent, expected: mtime.current });
      mtime.current = r.mtime;
      if (overwrite) flag(false);
      if (alive.current) setError(prev => (prev?.op === 'write' ? null : prev));
      if (textRef.current === sent) { dirty.current = false; if (alive.current) setStatus('saved'); }
      else if (alive.current) { setStatus('dirty'); timer.current = setTimeout(() => void save(), AUTOSAVE_MS); }
    } catch (e) {
      const info = fail('write', e);
      if (info.code === 'markdown_conflict') { flag(true); setError(null); }
      if (alive.current) setStatus('dirty');
    } finally { writing.current = false; writeSeq.current++; }
  }, [args, fail]);

  const setText = useCallback((value: string) => {
    textRef.current = value; dirty.current = true;
    setTextState(value); setStatus('dirty');
    clearTimeout(timer.current);
    if (!conflicted.current) timer.current = setTimeout(() => void save(), AUTOSAVE_MS);
  }, [save]);
  const flush = useCallback(() => save(), [save]);
  const keepMine = useCallback(() => save(true), [save]);
  const loadDisk = useCallback(async () => { clearTimeout(timer.current); await load(); }, [load]);
  const retry = useCallback(() => {
    if (error?.op === 'write') void save();
    else if (mtime.current === undefined) void load();
    else void poll();
  }, [error, save, load, poll]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; clearTimeout(timer.current); void save(); };
  }, [load, save]);
  const pollRef = useRef(poll); pollRef.current = poll;
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => { if (!document.hidden) void pollRef.current(); }, POLL_MS);
    return () => clearInterval(id);
  }, [live]);

  return { text, setText, loaded, path, status, conflict, error, revision, flush, keepMine, loadDisk, retry };
}
