import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { useSatelliteMode } from '../desktop/satellite';

export type MediaNote = { text: string; error: boolean; reveal?: string };
export type MediaActionSource = {
  /** Absolute path on the Mac that holds the file (local media only). */
  path?: string;
  /** Loaded blob:/data: URL (local media) or the hosted http(s) URL (remote media). */
  src?: string;
  /** Hosted media: the action works on the link, not on bytes. */
  remote?: boolean;
  name: string;
  kind: 'image' | 'video';
};

const DownloadIcon = () => <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const ShareIcon = () => <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path d="M12 15V4m0 0L8 8m4-4 4 4M6 12v7h12v-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>;

/** Phones and tablets (iPadOS reports a Macintosh user agent but has a touch screen). */
const isMobileDevice = () => typeof navigator !== 'undefined' && (/iPhone|iPad|Android/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/**
 * Download and Share for one image/video, with a visible note (the "toast") for every outcome.
 * - Desktop (Tauri macOS, file on this Mac): Download copies into ~/Downloads; Share puts the file on the clipboard and reveals it in Finder (no macOS share-sheet plugin exists).
 * - Satellite Mac: the file lives on the original Mac, so both fail loudly.
 * - Mobile / browser: Share uses the platform share sheet (Web Share with the file); Download uses the same sheet on phones (Save Image / Save Video / Save to Files) and a normal browser download elsewhere.
 * - Hosted media: Download opens the link, Share shares (or copies) the link.
 */
export function useMediaActions(source: MediaActionSource, report?: (note: string, error: boolean) => void) {
  const satellite = useSatelliteMode() === true;
  const [note, setNote] = useState<MediaNote | undefined>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const reportRef = useRef(report);
  reportRef.current = report;

  const show = useCallback((text: string, error: boolean, reveal?: string) => {
    clearTimeout(timer.current);
    reportRef.current?.(text, error);
    setNote({ text, error, reveal });
    if (!error) timer.current = setTimeout(() => setNote(undefined), 4000);
  }, []);
  const dismiss = useCallback(() => { clearTimeout(timer.current); setNote(undefined); }, []);

  const toFile = async () => {
    const { src, name } = sourceRef.current;
    if (!src) throw new Error(`The ${sourceRef.current.kind} is not loaded yet. Play or open it first.`);
    const blob = await (await fetch(src)).blob();
    return new File([blob], name, { type: blob.type });
  };
  const desktopFile = () => isTauri() && !isMobileDevice() && !satellite && !!sourceRef.current.path && !sourceRef.current.remote;

  const shareSheet = async () => {
    if (typeof navigator.share !== 'function') throw new Error('This device does not support sharing from here.');
    const file = await toFile();
    if (navigator.canShare && !navigator.canShare({ files: [file] })) throw new Error('This device cannot share this kind of file.');
    await navigator.share({ files: [file], title: file.name });
  };

  const download = async () => {
    const s = sourceRef.current;
    try {
      if (s.remote) {
        if (!s.src) throw new Error('No link to download.');
        if (isTauri()) await openUrl(s.src); else window.open(s.src, '_blank', 'noopener,noreferrer');
        show('Opened the link so you can save it', false);
      } else if (satellite) {
        throw new Error('This file is on your original Mac. Download it there; satellite Macs cannot save it yet.');
      } else if (desktopFile()) {
        const saved = await invoke<string>('save_media_to_downloads', { path: s.path });
        show(`Saved to Downloads: ${saved.split('/').pop()}`, false, saved);
      } else if (isMobileDevice() && typeof navigator.share === 'function') {
        await shareSheet(); // The sheet offers Save Image / Save Video / Save to Files.
        show('Choose Save Image, Save Video or Save to Files in the share sheet', false);
      } else {
        const file = await toFile();
        const url = URL.createObjectURL(file);
        const a = document.createElement('a');
        a.href = url; a.download = file.name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        show(`Downloading ${file.name}`, false);
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      show(`Could not download ${s.name}: ${message(e)}`, true);
    }
  };

  const share = async () => {
    const s = sourceRef.current;
    try {
      if (s.remote) {
        if (!s.src) throw new Error('No link to share.');
        if (typeof navigator.share === 'function') await navigator.share({ url: s.src, title: s.name });
        else { await navigator.clipboard.writeText(s.src); show('Link copied', false); }
      } else if (satellite) {
        throw new Error('This file is on your original Mac. Share it from there.');
      } else if (desktopFile()) {
        await invoke('copy_media_to_clipboard', { path: s.path });
        await revealItemInDir(s.path!);
        show(`${s.name} copied to the clipboard and shown in Finder. Paste it to share.`, false);
      } else {
        await shareSheet();
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return; // The user closed the share sheet.
      show(`Could not share ${s.name}: ${message(e)}`, true);
    }
  };

  const revealSaved = (path: string) => { void revealItemInDir(path).catch(e => show(`Could not reveal the file: ${message(e)}`, true)); };
  return { note, dismiss, download: () => void download(), share: () => void share(), revealSaved };
}

export type MediaActionsApi = ReturnType<typeof useMediaActions>;

/** Small icon buttons overlaid on the media's corner; shown on hover/focus (always on touch screens). */
export function MediaOverlayButtons({ api, label }: { api: MediaActionsApi; label: string }) {
  return <span className="generated-media-tools">
    <button type="button" aria-label={`Download ${label}`} title="Download" onClick={event => { event.stopPropagation(); api.download(); }}><DownloadIcon /></button>
    <button type="button" aria-label={`Share ${label}`} title="Share" onClick={event => { event.stopPropagation(); api.share(); }}><ShareIcon /></button>
  </span>;
}

/** Labelled Download / Share buttons for the lightbox action row. */
export function MediaBarButtons({ api }: { api: MediaActionsApi }) {
  return <>
    <button type="button" onClick={api.download}>Download</button>
    <button type="button" onClick={api.share}>Share</button>
  </>;
}

/** Visible confirmation / error for the last download or share. Errors stay until dismissed. */
export function MediaToast({ api }: { api: MediaActionsApi }) {
  const { note } = api;
  if (!note) return null;
  return <span className={`generated-media-toast${note.error ? ' generated-media-toast-error' : ''}`} role={note.error ? 'alert' : 'status'}>
    <span>{note.text}</span>
    {note.reveal && <button type="button" onClick={() => api.revealSaved(note.reveal!)}>Show</button>}
    <button type="button" aria-label="Dismiss" onClick={api.dismiss}>×</button>
  </span>;
}
