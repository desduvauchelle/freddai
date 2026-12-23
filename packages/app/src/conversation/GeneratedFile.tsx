import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { macReview, ReviewContext } from "../RecordingReview";
import { isTauri } from '@tauri-apps/api/core';
import { useSatelliteMode } from '../desktop/satellite';
import { openPath, openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogTrigger } from '@freddai/ui/components/dialog';
import type { ReactNode } from 'react';
import { Copy, Download, ExternalLink, FolderSearch, Link2, Share } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@freddai/ui/components/tooltip';
import { MessageMarkdown } from './MessageMarkdown';
import { hasNativeImageViewer, imageViewerStatus, onImageViewerAction, presentImage, presentPdf, type ImageViewerAction } from '../mobile/native-shell';
import { PdfViewer } from '../pdf/PdfViewer';
import { useGalleryImage } from './LightboxGallery';
import { Lightbox, type LightboxToolbarSpec } from './Lightbox';
import { useLightboxFlight } from './lightboxFlight';
import { MediaBarButtons, MediaOverlayButtons, MediaToast, useMediaActions, type ShareKind } from './MediaActions';
import './InlineMedia.css';

export type FileChunk = { mime: string; size: number; offset: number; data: string; path?: string; previewable?: boolean; kind?: 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'other' };
/** `length` is the requested bytes per chunk (the host clamps it); omit for the default 192 KiB. */
export type FileReader = (href: string, offset: number, length?: number) => Promise<FileChunk>;
export const GeneratedFileContext = createContext<FileReader | undefined>(undefined);
/** Desktop only: validates a thread-referenced HTML file and returns a URL the browser panel can load, plus its absolute path. */
export type LocalPageResolver = (href: string) => Promise<{ url: string; path: string }>;
export const LocalPageContext = createContext<LocalPageResolver | undefined>(undefined);

/** True for any local file reference (relative, absolute, file:// or sandbox:), never for web, anchor or other-scheme links. */
export function isGeneratedFile(href: string) {
  const raw = href.replace(/^(file:\/\/|sandbox:)/i, '');
  if (/^#/.test(raw) || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//') || /^(javascript|data|blob):/i.test(href)) return false;
  return raw.includes('/') || /\.[a-z0-9]{1,8}$/i.test(raw);
}
export const isImageFile = (href: string) => /\.(png|jpe?g|gif|webp|svg)$/i.test(href);
export const isVideoFile = (href: string) => /\.(mp4|m4v|mov|webm)$/i.test(href);
export const isAudioFile = (href: string) => /\.(mp3|m4a|wav|ogg)$/i.test(href);
export const isHtmlFile = (href: string) => /\.html?$/i.test(href);

const decodeBase64 = (data: string) => Uint8Array.from(atob(data), c => c.charCodeAt(0));
const utf8 = (parts: string[]) => new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(parts.join('')));
type Loaded = { kind: 'media'; mime: string; url: string } | { kind: 'text'; mime: string; text: string } | { kind: 'none' };
export type FileProgress = { loaded: number; total: number };
export type GeneratedFileOptions = { length?: number; mode?: 'data' | 'blob' };
const MAX_DATA_BYTES = 25 * 1024 * 1024;
const MAX_BLOB_BYTES = 400 * 1024 * 1024;
export const VIDEO_PROBE_BYTES = 64 * 1024;
export const MEDIA_CHUNK_BYTES = 4 * 1024 * 1024;
const LARGE_FILE_BYTES = 150 * 1024 * 1024;
const formatBytes = (n: number) => n >= 1024 * 1024 * 1024 ? `${(n / 1024 / 1024 / 1024).toFixed(1)} GB` : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(n >= 100 * 1024 * 1024 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

/**
 * Reads a referenced file through the host in bounded chunks while `active`; releases the data when inactive.
 * `mode: 'data'` (default) builds a data: URL; `mode: 'blob'` accumulates bytes into a Blob object URL (revoked on release) for large media.
 */
function useGeneratedFile(href: string, active: boolean, options: GeneratedFileOptions = {}) {
  const read = useContext(GeneratedFileContext);
  const reader = useRef(read);
  reader.current = read;
  const { length, mode = 'data' } = options;
  const [loaded, setLoaded] = useState<Loaded | undefined>();
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<FileProgress | undefined>();
  useEffect(() => {
    if (!active) { setLoaded(undefined); setPath(''); setError(''); setProgress(undefined); return; }
    let cancelled = false;
    let objectUrl = '';
    setLoaded(undefined); setError(''); setProgress(undefined);
    void (async () => {
      const read = reader.current;
      if (!read) throw new Error('Open this conversation in a connected Freddai app to preview the file.');
      const chunks: string[] = [];
      const bytes: Uint8Array[] = [];
      let offset = 0;
      let first: FileChunk | undefined;
      const limit = mode === 'blob' ? MAX_BLOB_BYTES : MAX_DATA_BYTES;
      while (!cancelled) {
        const part = length ? await read(href, offset, length) : await read(href, offset);
        first ??= part;
        if (part.size > limit) throw new Error(`File too large to preview (${Math.round(part.size / 1048576)} MB)`);
        if (part.offset !== offset || part.size !== first.size || part.mime !== first.mime) throw new Error('File changed while loading. Close and try again.');
        if (part.size === 0 && part.previewable !== false && part.kind !== 'other') throw new Error('File is empty');
        if (part.path && !cancelled) setPath(part.path);
        if (part.previewable === false || part.kind === 'other') { if (!cancelled) setLoaded({ kind: 'none' }); break; }
        let got: number;
        if (mode === 'blob') { const chunk = decodeBase64(part.data); got = chunk.length; bytes.push(chunk); }
        else { got = atob(part.data).length; chunks.push(part.data); }
        if (!got || offset + got > part.size) throw new Error('Incomplete file preview.');
        offset += got;
        if (mode === 'blob' && !cancelled) setProgress({ loaded: offset, total: part.size });
        if (offset === part.size) {
          if (cancelled) break;
          if (mode === 'blob') { objectUrl = URL.createObjectURL(new Blob(bytes as BlobPart[], { type: part.mime })); setLoaded({ kind: 'media', mime: part.mime, url: objectUrl }); }
          // Each transfer chunk is divisible by three, so base64 concatenation stays valid.
          else if (/^(text\/|application\/json$)/.test(part.mime)) setLoaded({ kind: 'text', mime: part.mime, text: utf8(chunks) });
          else setLoaded({ kind: 'media', mime: part.mime, url: `data:${part.mime};base64,${chunks.join('')}` });
          break;
        }
      }
    })().catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [active, href, length, mode]);
  return { loaded, path, error, setError, progress };
}

/** Reads only the first small chunk to learn size/mime/kind (and surface host errors) without downloading the file. */
function useFileProbe(href: string, active: boolean) {
  const read = useContext(GeneratedFileContext);
  const reader = useRef(read);
  reader.current = read;
  const [info, setInfo] = useState<{ size: number; mime: string; kind?: string; path?: string; previewable?: boolean } | undefined>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void (async () => {
      const read = reader.current;
      if (!read) throw new Error('Open this conversation in a connected Freddai app to preview the file.');
      const part = await read(href, 0, VIDEO_PROBE_BYTES);
      if (!cancelled) setInfo({ size: part.size, mime: part.mime, kind: part.kind, path: part.path, previewable: part.previewable });
    })().catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
  }, [active, href]);
  return { info, error };
}

type ActionReporter = (note: string, error: boolean) => void;
type PathAction = ImageViewerAction & { run: () => void };
/**
 * The single implementation of the path actions (copy / open / reveal) shared by the web buttons and the native image viewer.
 * `report` receives each note; an empty note clears it.
 */
function usePathActions(path: string, href: string | undefined, report: ActionReporter): PathAction[] {
  const resolvePage = useContext(LocalPageContext);
  const satellite = useSatelliteMode() === true;
  const native = isTauri();
  const run = (action: () => Promise<unknown>, failure: string) => { report('', false); void action().catch(e => report(`${failure}: ${String(e)}`, true)); };
  // On a satellite Mac the path exists only on the original Mac: open via the host's preview route, or say so loudly.
  const openOnHost = () => {
    if (!href || !resolvePage) { report('Could not open the file: This file is on your original Mac.', true); return; }
    run(async () => {
      try { await openUrl((await resolvePage(href)).url); }
      catch (e) { throw new Error(`This file is on your original Mac and can't be opened here: ${e instanceof Error ? e.message : String(e)}`); }
    }, 'Could not open the file');
  };
  const actions: PathAction[] = [{ id: 'copy', label: 'Copy path', run: () => run(async () => { await navigator.clipboard.writeText(path); report('Path copied', false); }, 'Could not copy the path') }];
  if (native) actions.push({ id: 'open', label: 'Open in default app', run: () => satellite ? openOnHost() : run(() => openPath(path), 'Could not open the file') });
  if (native && !satellite) actions.push({ id: 'reveal', label: 'Reveal in Finder', run: () => run(() => revealItemInDir(path), 'Could not reveal the file') });
  return actions;
}

/**
 * Presents `input` in the full-screen native image viewer (when `hasNativeImageViewer()`), wiring its action buttons to `handlers`.
 * Notes go to the viewer's status line while it is open. Rejections are passed to `onError`, never swallowed.
 */
function useNativeImageViewer(onError: (message: string) => void) {
  const viewing = useRef(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const status: ActionReporter = (note, error) => {
    if (!note) return;
    void imageViewerStatus(note, error).catch(e => onErrorRef.current(`Could not update the image viewer: ${String(e)}`));
  };
  const present = (input: { src: string; title: string; caption: string | null }, actions: PathAction[]) => {
    void (async () => {
      let unlisten = () => {};
      try {
        unlisten = await onImageViewerAction(id => actions.find(a => a.id === id)?.run());
        viewing.current = true;
        await presentImage({ ...input, actions: actions.map(({ id, label }) => ({ id, label })) });
      } catch (e) {
        onErrorRef.current(`The image viewer could not be opened: ${e instanceof Error ? e.message : String(e)}`);
      } finally { viewing.current = false; unlisten(); }
    })();
  };
  return { viewing, status, present };
}

const PATH_ICONS = { copy: Copy, open: ExternalLink, reveal: FolderSearch } as const;

/** `bar` is the one-line footer form: the path ellipsised on the left, icon-only buttons (tooltip + aria-label) on the right. */
export function PathActions({ path, href, variant = 'full' }: { path: string; href?: string; variant?: 'full' | 'bar' }) {
  const [note, setNote] = useState('');
  const actions = usePathActions(path, href, setNote);
  const feedback = note && <small role={note.startsWith('Path copied') ? 'status' : 'alert'} title={note}>{note}</small>;
  if (variant === 'bar') return <TooltipProvider>
    <div className="generated-file-actions generated-file-actions-bar">
      <code title={path}>{path}</code>
      {feedback}
      {actions.map(a => { const Icon = PATH_ICONS[a.id as keyof typeof PATH_ICONS] ?? Copy; return <Tooltip key={a.id}>
        <TooltipTrigger asChild><button type="button" aria-label={a.label} onClick={a.run}><Icon size={14} aria-hidden="true"/></button></TooltipTrigger>
        <TooltipContent>{a.label}</TooltipContent>
      </Tooltip>; })}
    </div>
  </TooltipProvider>;
  return <div className="generated-file-actions">
    <code>{path}</code>
    {actions.map(a => <button key={a.id} type="button" onClick={a.run}>{a.label}</button>)}
    {feedback}
  </div>;
}

/** Generic preview dialog for PDFs, text, sandboxed HTML (when no browser panel exists) and unpreviewable files. */
export function GeneratedFile({ href, children }: { href: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const { loaded, path, error, setError } = useGeneratedFile(href, open);
  const label = typeof children === 'string' ? children : 'Generated file';
  const name = href.split('/').pop() || 'Generated file';
  const isPdf = loaded?.kind === 'media' && loaded.mime === 'application/pdf';
  const pdfUrl = isPdf ? loaded.url : '';
  const pdfBase64 = pdfUrl.slice(pdfUrl.indexOf(',') + 1);
  const pdfBytes = useMemo(() => pdfUrl ? decodeBase64(pdfBase64) : undefined, [pdfUrl, pdfBase64]);
  const [nativeFailed, setNativeFailed] = useState(false);
  const nativePdf = isPdf && hasNativeImageViewer() && !nativeFailed;
  useEffect(() => {
    if (!open) { setNativeFailed(false); return; }
    if (!nativePdf) return;
    let cancelled = false;
    presentPdf({ name, dataBase64: pdfBase64 })
      .then(() => { if (!cancelled) setOpen(false); })
      .catch(err => { console.error('[GeneratedFile]', { event: 'native_pdf_viewer_failed', error: err instanceof Error ? err.message : String(err) }); if (!cancelled) setNativeFailed(true); });
    return () => { cancelled = true; };
  }, [open, nativePdf, name, pdfBase64]);
  const openExternally = isTauri() && path ? () => { openPath(path).catch(err => console.error('[GeneratedFile]', { event: 'open_default_app_failed', path, error: err instanceof Error ? err.message : String(err) })); } : undefined;
  const preview = () => {
    if (error) return <p role="alert">{error}</p>;
    if (!loaded || nativePdf) return <p role="status">Loading preview…</p>;
    if (loaded.kind === 'none') return <p role="status">This file type cannot be previewed here.</p>;
    if (loaded.kind === 'media') return isPdf && pdfBytes
      ? <PdfViewer data={pdfBytes} name={name} onOpenExternally={openExternally} />
      : <img src={loaded.url} alt={label} className="generated-file-image" onError={() => setError('The image could not be displayed.')} />;
    if (loaded.mime === 'text/html') return <iframe title="HTML preview" sandbox="" srcDoc={loaded.text} className="generated-file-frame generated-file-html" />;
    if (loaded.mime === 'text/markdown') return <div className="generated-file-markdown"><MessageMarkdown text={loaded.text} /></div>;
    return <pre className="generated-file-text">{loaded.text}</pre>;
  };
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><button type="button" className="generated-file-link">{children}</button></DialogTrigger>
    <DialogContent className={isPdf ? 'generated-file-dialog generated-file-dialog-pdf' : 'generated-file-dialog'} onEscapeKeyDown={e => e.stopPropagation()}>
      <DialogHeader><DialogTitle>{name}</DialogTitle><DialogDescription>File preview from your Mac</DialogDescription></DialogHeader>
      {path && <PathActions path={path} href={href} />}
      {preview()}
    </DialogContent>
  </Dialog>;
}

/** True once the holder scrolls near the viewport (immediately where IntersectionObserver is unavailable). */
function useNearViewport(holder: React.RefObject<HTMLSpanElement | null>) {
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (visible || !holder.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { setVisible(true); observer.disconnect(); } }, { rootMargin: '200px' });
    observer.observe(holder.current);
    return () => observer.disconnect();
  }, [visible, holder]);
  return visible;
}

/** Inline thumbnail that loads when scrolled into view and opens a full-viewport lightbox. */
export function InlineImage({ href, alt }: { href: string; alt: string }) {
  const holder = useRef<HTMLSpanElement>(null);
  const visible = useNearViewport(holder);
  const [open, setOpen] = useState(false);
  // Keep loading while open so a lightbox reached by arrow keys works for images that never scrolled into view.
  const { loaded, path, error, setError } = useGeneratedFile(href, visible || open);
  const url = loaded?.kind === 'media' ? loaded.url : '';
  const viewer = useNativeImageViewer(setError);
  const nativeViewer = hasNativeImageViewer();
  const thumb = useRef<HTMLButtonElement>(null);
  const gallery = useGalleryImage({ title: alt || href.split('/').pop() || 'Image', host: holder, trigger: () => thumb.current, enabled: !nativeViewer && !error && loaded?.kind !== 'none', open, setOpen });
  const flight = useLightboxFlight({ getThumb: () => thumb.current?.querySelector('img') ?? null, instant: gallery.instant });
  const viewerReport: ActionReporter = (note, isError) => { if (viewer.viewing.current) viewer.status(note, isError); };
  const media = useMediaActions({ path, src: url, name: baseName(href), kind: 'image' }, viewerReport);
  const actions = usePathActions(path, href, (note, isError) => note ? media.notify(note, isError) : media.dismiss());
  const mediaActions: PathAction[] = [{ id: 'download', label: 'Download', run: media.download }, { id: 'share', label: 'Share', run: media.share }];
  const openLightbox = () => { flight.capture(); gallery.onOpenChange(true); };
  const action = (id: string) => path ? actions.find(a => a.id === id) : undefined;
  const openApp = action('open'), reveal = action('reveal'), copyPath = action('copy');
  const toolbar: LightboxToolbarSpec = {
    primary: [
      { id: 'download', label: 'Download', icon: Download, run: media.download },
      { id: 'share', label: media.shareLabel, icon: shareIcon(media.shareKind), run: media.share },
      ...(openApp ? [{ id: 'open', label: 'Open in default app', icon: ExternalLink, run: openApp.run, narrowOverflow: true }] : []),
    ],
    overflow: [
      ...(reveal ? [{ id: 'reveal', label: 'Reveal in Finder', icon: FolderSearch, run: reveal.run }] : []),
      ...(copyPath ? [{ id: 'copy', label: 'Copy path', icon: Copy, run: copyPath.run }] : []),
    ],
    overflowHeader: path || undefined,
  };
  const placeholder = error ? <span role="alert">{alt || href}: {error}</span> : <span role="status">{loaded?.kind === 'none' ? `${alt || href} is not an image` : `Loading ${alt || 'image'}…`}</span>;
  return <span ref={holder} className="generated-thumb generated-media-host">
    {error ? <span role="alert" className="generated-thumb-error">{alt || href}: {error}</span>
      : !url ? <span role="status" className="generated-thumb-loading">{loaded?.kind === 'none' ? `${alt || href} is not an image` : `Loading ${alt || 'image'}…`}</span>
      : <span className="generated-media-frame">
        <button ref={thumb} type="button" className="generated-thumb-button" aria-label={`Open image: ${alt || href}`} onClick={() => nativeViewer ? viewer.present({ src: url, title: alt || href.split('/').pop() || 'Image', caption: path || null }, [...(path ? actions : []), ...mediaActions]) : openLightbox()}>
          <img src={url} alt={alt} loading="lazy" onError={() => setError('The image could not be displayed.')} />
        </button>
        <MediaOverlayButtons api={media} label={`image: ${alt || baseName(href)}`} />
      </span>}
    {url && !open && <MediaToast api={media} />}
    {(url || open) && !nativeViewer && <Lightbox open={open} onOpenChange={setOpen} gallery={gallery} flight={flight} toolbar={toolbar} toast={<MediaToast api={media} />}
      src={url} alt={alt} title={alt || href.split('/').pop() || 'Image'} description="Image preview from your Mac"
      onImageError={() => setError('The image could not be displayed.')}
      media={url && !error ? undefined : placeholder} />}
  </span>;
}

/** Hosted image (http/https) rendered like InlineImage but loaded straight from its URL; falls back to a link if it fails. */
export function RemoteImage({ src, alt }: { src: string; alt: string }) {
  const holder = useRef<HTMLSpanElement>(null);
  const visible = useNearViewport(holder);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  // The full-size image failed inside the open lightbox: keep it open and say so there (the thumbnail itself still renders).
  const [stageFailed, setStageFailed] = useState(false);
  useEffect(() => { if (!open) setStageFailed(false); }, [open]);
  const [viewerError, setViewerError] = useState('');
  const label = alt || src.split('?')[0].split('/').pop() || 'image';
  const viewer = useNativeImageViewer(setViewerError);
  const nativeViewer = hasNativeImageViewer();
  const thumb = useRef<HTMLButtonElement>(null);
  const gallery = useGalleryImage({ title: label, host: holder, trigger: () => thumb.current, enabled: !nativeViewer && !failed, open, setOpen });
  const flight = useLightboxFlight({ getThumb: () => thumb.current?.querySelector('img') ?? null, instant: gallery.instant });
  const media = useMediaActions({ src, remote: true, name: label, kind: 'image' }, (message, isError) => { if (viewer.viewing.current) viewer.status(message, isError); });
  const report: ActionReporter = (message, isError) => message ? media.notify(message, isError) : media.dismiss();
  const openLink = () => {
    setViewerError(''); report('', false);
    if (isTauri()) void openUrl(src).catch(e => report(`Could not open the link: ${String(e)}`, true));
    else window.open(src, '_blank', 'noopener,noreferrer');
  };
  const copyLink = () => { report('', false); void navigator.clipboard.writeText(src).then(() => report('Link copied', false), e => report(`Could not copy the link: ${String(e)}`, true)); };
  const linkActions: PathAction[] = [{ id: 'openLink', label: 'Open link', run: openLink }, { id: 'copyLink', label: 'Copy link', run: copyLink }, { id: 'download', label: 'Download', run: media.download }, { id: 'share', label: 'Share', run: media.share }];
  const openLightbox = () => { flight.capture(); gallery.onOpenChange(true); };
  const toolbar: LightboxToolbarSpec = stageFailed ? {
    // Only what still makes sense for an image that will not load.
    primary: [{ id: 'openLink', label: 'Open link in browser', icon: ExternalLink, run: openLink }, { id: 'copyLink', label: 'Copy link', icon: Link2, run: copyLink }],
    overflowHeader: src,
  } : {
    primary: [
      { id: 'download', label: 'Download', icon: Download, run: media.download },
      { id: 'share', label: media.shareLabel, icon: shareIcon(media.shareKind), run: media.share },
    ],
    overflow: [
      { id: 'openLink', label: 'Open link in browser', icon: ExternalLink, run: openLink },
      // When navigator.share is missing the primary button already is "Copy link".
      ...(media.shareKind === 'copy-link' ? [] : [{ id: 'copyLink', label: 'Copy link', icon: Link2, run: copyLink }]),
    ],
    overflowHeader: src,
  };
  return <span ref={holder} className="generated-thumb generated-media-host">
    {failed ? <span role="alert" className="generated-thumb-error">The image could not be loaded: <a href={src} target="_blank" rel="noopener noreferrer">{src}</a></span>
      : !visible ? <span role="status" className="generated-thumb-loading">Loading {label}…</span>
      : <span className="generated-media-frame">
        <button ref={thumb} type="button" className="generated-thumb-button" aria-label={`Open image: ${label}`} onClick={() => nativeViewer ? viewer.present({ src, title: label, caption: null }, linkActions) : openLightbox()}>
          <img src={src} alt={alt || label} loading="lazy" referrerPolicy="no-referrer" onError={() => { setFailed(true); setOpen(false); }} />
        </button>
        <MediaOverlayButtons api={media} label={`image: ${label}`} />
      </span>}
    {visible && !failed && !open && <MediaToast api={media} />}
    {viewerError && <span role="alert" className="generated-thumb-error">{label}: {viewerError}</span>}
    {(visible || open) && !failed && !nativeViewer && <Lightbox open={open} onOpenChange={setOpen} gallery={gallery} flight={flight} toolbar={toolbar} toast={<MediaToast api={media} />}
      src={src} alt={alt || label} title={label} description="Hosted image preview"
      onImageError={() => setStageFailed(true)}
      media={stageFailed ? <span role="alert" className="generated-lightbox-error">The image could not be loaded.</span> : undefined} />}
  </span>;
}

const shareIcon = (kind: ShareKind) => kind === 'copy-image' ? Copy : kind === 'copy-link' ? Link2 : Share;

// React's media element typings omit referrerPolicy, but browsers honor it on <video>/<audio> (hosted media must not leak the app origin).
const NO_REFERRER = { referrerPolicy: 'no-referrer' } as object;
const baseName = (href: string) => { const name = href.split('?')[0].split('/').filter(Boolean).pop() ?? href; try { return decodeURIComponent(name); } catch { return name; } };
const PlayIcon = () => <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>;
const ExpandIcon = () => <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>;

/** Local files up to this size are loaded as soon as they scroll into view so the video shows its first frame; bigger ones wait for a click. */
export const POSTER_MAX_BYTES = 32 * 1024 * 1024;

/**
 * Local video/audio. Video shows a full-width thumbnail (first frame at the real aspect ratio, 16:9 placeholder until known) with a play overlay;
 * small files load on scroll-into-view so the frame is real, large ones load on click. Audio stays a compact card that downloads on Play.
 */
export function InlineVideo({ href, alt, audio = false }: { href: string; alt: string; audio?: boolean }) {
  const holder = useRef<HTMLSpanElement>(null);
  const visible = useNearViewport(holder);
  const [play, setPlay] = useState(false);
  const [started, setStarted] = useState(false);
  const [open, setOpen] = useState(false);
  const [ratio, setRatio] = useState<number | undefined>();
  const resume = useRef(0);
  const videoEl = useRef<HTMLVideoElement>(null);
  const { info, error: probeError } = useFileProbe(href, visible);
  const eager = !audio && !!info && info.previewable !== false && info.kind !== 'other' && info.size <= POSTER_MAX_BYTES;
  const { loaded, path, error: loadError, setError, progress } = useGeneratedFile(href, play || eager, { length: MEDIA_CHUNK_BYTES, mode: 'blob' });
  const error = probeError || loadError;
  const name = baseName(href);
  const label = alt || name;
  const url = loaded?.kind === 'media' ? loaded.url : '';
  const unsupported = info?.previewable === false || info?.kind === 'other' || loaded?.kind === 'none';
  const large = !!info && info.size > LARGE_FILE_BYTES;
  const loading = (play || eager) && !url && !error && !unsupported;
  const pct = progress && progress.total ? Math.min(100, Math.round(progress.loaded / progress.total * 100)) : 0;
  const media = useMediaActions({ path: path || info?.path, src: url, name, kind: 'video' });
  const companionReview = useContext(ReviewContext);
  const satellite = useSatelliteMode();
  const location = path || info?.path;
  useEffect(() => {
    const el = holder.current;
    if (!location || (!audio && !/\.mp4$/i.test(location)) || !el || unsupported || error || satellite || !window.IntersectionObserver) return;
    const review = companionReview ?? (isTauri() && /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints < 2 ? macReview : undefined);
    if (!review) return;
    const observer = new IntersectionObserver(entries => {
      if (document.hidden || !document.hasFocus() || !entries.some(e => e.isIntersecting)) return;
      observer.disconnect();
      void review({event:true, shown:[location]}).catch(e => setError("Could not record first display: " + String(e)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [audio, location, companionReview, satellite, unsupported, error, setError]);
  const mediaProps = { controls: true, preload: 'metadata' as const, src: url, onError: () => setError(`The ${audio ? 'audio' : 'video'} could not be played.`) };
  const player = (inLightbox: boolean) => audio
    ? <audio {...mediaProps} autoPlay />
    : <video {...mediaProps} playsInline autoPlay className={inLightbox ? 'generated-video generated-video-lightbox' : 'generated-video'}
      onLoadedMetadata={e => { if (inLightbox && resume.current) e.currentTarget.currentTime = resume.current; }} />;
  const expand = (event: React.MouseEvent) => {
    const el = (event.currentTarget as HTMLElement).closest('.generated-media')?.querySelector('video');
    resume.current = el?.currentTime ?? 0;
    setStarted(true);
    setOpen(true);
  };
  const status = loading ? (progress ? `Loading ${pct}% (${formatBytes(progress.loaded)} of ${formatBytes(progress.total)})` : 'Loading…')
    : large ? `Large file (${formatBytes(info!.size)}), may take a while over the phone connection`
    : info ? `Play · ${formatBytes(info.size)}` : '';
  const startVideo = () => {
    setStarted(true);
    setPlay(true);
    const attempt = videoEl.current?.play?.();
    if (attempt && typeof attempt.catch === 'function') void attempt.catch(e => setError(`The video could not be played: ${e instanceof Error ? e.message : String(e)}`));
  };
  const videoCard = <>
    <span className="generated-media-stage" style={{ aspectRatio: ratio ?? 16 / 9 }}>
      {url && !open && <video ref={videoEl} src={url} preload="metadata" playsInline controls={started} autoPlay={started} className="generated-video"
        onLoadedMetadata={e => { const v = e.currentTarget; if (v.videoWidth && v.videoHeight) setRatio(v.videoWidth / v.videoHeight); if (!started) v.currentTime = 0.1; }}
        onError={() => setError('The video could not be played.')} />}
      {open && <span className="generated-thumb-loading generated-media-expanded">Playing in expanded view</span>}
      {!started && !open && <button type="button" className="generated-media-play" disabled={!info || loading} onClick={startVideo} aria-label={`Play video: ${label}`}>
        <span className="generated-media-icon"><PlayIcon /></span>
        {status && <small>{status}</small>}
        {loading && <progress max={100} value={pct} aria-label="Loading progress" />}
      </button>}
      {url && !open && <button type="button" className="generated-media-expand" aria-label={`Expand video: ${label}`} onClick={expand}><ExpandIcon /></button>}
      {!open && <MediaOverlayButtons api={media} label={`video: ${label}`} />}
    </span>
    <button type="button" className="generated-media-title" onClick={expand} disabled={!url}>{label}</button>
  </>;
  const audioCard = url
    ? <span className="generated-media-player">{player(false)}</span>
    : <button type="button" className="generated-media-card" disabled={loading || (!info && !play)} onClick={() => setPlay(true)} aria-label={`Play audio: ${label}`}>
      <span className="generated-media-icon"><PlayIcon /></span>
      <span className="generated-media-text">
        <strong>{label}</strong>
        <small>{status || 'Play'}</small>
        {loading && <progress max={100} value={pct} aria-label="Loading progress" />}
      </span>
    </button>;
  return <span ref={holder} className="generated-thumb generated-media generated-media-host">
    {error ? <span role="alert" className="generated-thumb-error">{label}: {error}</span>
      : unsupported ? <span role="status" className="generated-thumb-loading">{label} cannot be previewed here</span>
      : audio ? audioCard : videoCard}
    {!audio && !error && <MediaToast api={media} />}
    {url && !audio && <Lightbox open={open} onOpenChange={setOpen} src={url} alt={label} title={label} description="Video preview from your Mac" media={player(true)}>
      {path && <PathActions path={path} href={href} />}
      <div className="generated-file-actions"><MediaBarButtons api={media} /><MediaToast api={media} /></div>
    </Lightbox>}
  </span>;
}

/** Hosted video/audio played straight from its URL; falls back to a link if it fails. */
export function RemoteVideo({ src, alt, audio = false }: { src: string; alt: string; audio?: boolean }) {
  const holder = useRef<HTMLSpanElement>(null);
  const visible = useNearViewport(holder);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState('');
  const label = alt || baseName(src);
  const openLink = () => {
    setNote('');
    if (isTauri()) void openUrl(src).catch(e => setNote(`Could not open the link: ${String(e)}`));
    else window.open(src, '_blank', 'noopener,noreferrer');
  };
  const copyLink = () => { setNote(''); void navigator.clipboard.writeText(src).then(() => setNote('Link copied'), e => setNote(`Could not copy the link: ${String(e)}`)); };
  const onError = () => { setFailed(true); setOpen(false); };
  const media = useMediaActions({ src, remote: true, name: label, kind: 'video' });
  const video = (inLightbox: boolean) => <video controls playsInline preload="metadata" {...NO_REFERRER} src={src} className={inLightbox ? 'generated-video generated-video-lightbox' : 'generated-video'} onError={onError} />;
  return <span ref={holder} className="generated-thumb generated-media generated-media-host">
    {failed ? <span role="alert" className="generated-thumb-error">The {audio ? 'audio' : 'video'} could not be loaded: <a href={src} target="_blank" rel="noopener noreferrer">{src}</a></span>
      : !visible ? <span role="status" className="generated-thumb-loading">Loading {label}…</span>
      : audio ? <audio controls preload="metadata" {...NO_REFERRER} src={src} onError={onError} />
      : <>
        <span className="generated-media-player">
          {open ? <span className="generated-thumb-loading">Playing in expanded view</span> : video(false)}
          {!open && <button type="button" className="generated-media-expand" aria-label={`Expand video: ${label}`} onClick={() => setOpen(true)}><ExpandIcon /></button>}
          {!open && <MediaOverlayButtons api={media} label={`video: ${label}`} />}
        </span>
        <button type="button" className="generated-media-title" onClick={() => setOpen(true)}>{label}</button>
      </>}
    {visible && !failed && !audio && <MediaToast api={media} />}
    {visible && !failed && !audio && <Lightbox open={open} onOpenChange={setOpen} src={src} alt={label} title={label} description="Hosted video preview" media={video(true)}>
      <div className="generated-file-actions">
        <code>{src}</code>
        <button type="button" onClick={openLink}>Open link</button>
        <button type="button" onClick={copyLink}>Copy link</button>
        <MediaBarButtons api={media} />
        {note && <small role={note.startsWith('Link copied') ? 'status' : 'alert'}>{note}</small>}
        <MediaToast api={media} />
      </div>
    </Lightbox>}
  </span>;
}
