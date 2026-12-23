import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ExternalLink, Minus, Plus, Share2 } from 'lucide-react';
import { loadPdfJs, type PdfDocument, type PdfPage } from './pdfjs';
import {
  DOUBLE_TAP_ZOOM, PAGE_PAD, PDF_FAILURE_TEXT, canvasBacking, clampZoom, currentPage, fitScale, layoutPages, pagesWithin,
  parsePageInput, pdfFailureReason, stepZoom, wheelZoom, type PageSize, type PdfFailureReason,
} from './pdfViewerMath';
import { registerLocalZoom, type ZoomCommand } from '../desktop/ui-zoom';
import './PdfViewer.css';

export type PdfViewerProps = {
  data: Uint8Array | ArrayBuffer;
  name: string;
  /** Desktop: opens the file in the default app. Shown in the toolbar and on the error panel. */
  onOpenExternally?: () => void;
  onShare?: () => void;
  className?: string;
};

type Status = { kind: 'loading' } | { kind: 'ready'; doc: PdfDocument } | { kind: 'error'; reason: PdfFailureReason; message: string };
type ZoomAnchor = { x: number; y: number };

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const dpr = () => (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1);

/** One page: a sized placeholder that holds a canvas while near the viewport and drops it when far away. */
function PdfPageView({ doc, index, left, top, width, height, renderScale, near, far, onFailed }: {
  doc: PdfDocument; index: number; left: number; top: number; width: number; height: number; renderScale: number; near: boolean; far: boolean; onFailed: (page: number, error: unknown) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const renderedKey = useRef('');
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    if (!far) { el.replaceChildren(); renderedKey.current = ''; return; }
    if (!near) return;
    const ratio = dpr();
    const key = `${renderScale.toFixed(4)}@${ratio}`;
    if (renderedKey.current === key) return;
    let task: { cancel: () => void; promise: Promise<unknown> } | undefined;
    let dead = false;
    (async () => {
      const page: PdfPage = await doc.getPage(index + 1);
      if (dead) return;
      const base = page.getViewport({ scale: 1 });
      const backing = canvasBacking(base.width * renderScale, base.height * renderScale, ratio);
      const viewport = page.getViewport({ scale: renderScale * backing.ratio });
      const canvas = document.createElement('canvas');
      canvas.width = backing.width; canvas.height = backing.height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('This environment cannot draw a PDF page');
      task = page.render({ canvasContext: context, viewport, canvas });
      await task.promise;
      if (dead) return;
      el.replaceChildren(canvas);
      renderedKey.current = key;
    })().catch(error => {
      if (dead || (error && typeof error === 'object' && (error as { name?: string }).name === 'RenderingCancelledException')) return;
      onFailed(index + 1, error);
    });
    return () => { dead = true; task?.cancel(); };
  }, [doc, index, near, far, renderScale, onFailed]);
  return <div className="pdf-viewer-page" data-page={index + 1} style={{ left, top, width, height }}><div ref={host} className="pdf-viewer-canvas" /></div>;
}

export function PdfViewer({ data, name, onOpenExternally, onShare, className }: PdfViewerProps) {
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>({ kind: 'loading' });
  const [sizes, setSizes] = useState<PageSize[]>([]);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [zoom, setZoomState] = useState(1);
  const zoomRef = useRef(1);
  const [renderScale, setRenderScale] = useState<number | undefined>();
  const [scrollTop, setScrollTop] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
  const [pageError, setPageError] = useState('');
  const pending = useRef<{ r: number; left: number; top: number; ax: number; ay: number } | undefined>(undefined);

  // Open the document.
  useEffect(() => {
    let dead = false; let destroy: (() => Promise<void>) | undefined;
    setStatus({ kind: 'loading' }); setSizes([]); setPageError(''); setRenderScale(undefined); zoomRef.current = 1; setZoomState(1);
    const bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data).slice();
    const byteLength = bytes.byteLength;
    const fail = (error: unknown, pages?: number) => {
      const reason = pdfFailureReason(error, pages);
      console.error('[PdfViewer]', { event: 'pdf_viewer_load_failed', name, bytes: byteLength, reason, error: errorMessage(error) });
      if (!dead) setStatus({ kind: 'error', reason, message: errorMessage(error) });
    };
    (async () => {
      const pdfjs = await loadPdfJs();
      const task = pdfjs.getDocument({ data: bytes });
      destroy = () => task.destroy();
      const doc = await task.promise;
      if (dead) return;
      if (doc.numPages < 1) { fail(new Error('The document has 0 pages'), 0); return; }
      const first = (await doc.getPage(1)).getViewport({ scale: 1 });
      if (dead) return;
      const firstSize = { width: first.width, height: first.height };
      setSizes(Array.from({ length: doc.numPages }, () => firstSize));
      setStatus({ kind: 'ready', doc });
      // Real per-page sizes, in batches, so mixed-size documents get the right scrollbar without blocking first paint.
      const all: PageSize[] = Array.from({ length: doc.numPages }, () => firstSize);
      for (let start = 1; start < doc.numPages; start += 25) {
        const end = Math.min(doc.numPages, start + 25);
        const pages = await Promise.all(Array.from({ length: end - start }, (_, i) => doc.getPage(start + i + 1)));
        if (dead) return;
        pages.forEach((p, i) => { const v = p.getViewport({ scale: 1 }); all[start + i] = { width: v.width, height: v.height }; });
        setSizes(all.slice());
      }
    })().catch(error => fail(error));
    return () => { dead = true; void destroy?.(); };
  }, [data, name]);

  // Track the scroller size.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [status.kind]);

  const maxPageWidth = useMemo(() => sizes.reduce((m, s) => Math.max(m, s.width), 0), [sizes]);
  const fit = fitScale(box.width, maxPageWidth);
  const cssScale = fit * zoom;
  const layout = useMemo(() => layoutPages(sizes, cssScale), [sizes, cssScale]);
  const innerWidth = Math.max(box.width, layout.maxWidth + PAGE_PAD * 2);

  // Debounce the (expensive) bitmap re-render; the old bitmap is CSS-scaled meanwhile.
  useEffect(() => {
    if (status.kind !== 'ready' || maxPageWidth === 0) return;
    if (renderScale === undefined) { setRenderScale(cssScale); return; }
    const timer = setTimeout(() => setRenderScale(cssScale), 150);
    return () => clearTimeout(timer);
  }, [cssScale, status.kind, maxPageWidth, renderScale]);

  const applyZoom = useCallback((next: number, anchor?: ZoomAnchor) => {
    const el = scroller.current;
    const clamped = clampZoom(next);
    const old = zoomRef.current;
    if (!el || clamped === old) return;
    const ax = anchor?.x ?? el.clientWidth / 2; const ay = anchor?.y ?? el.clientHeight / 2;
    pending.current = { r: clamped / old, left: el.scrollLeft, top: el.scrollTop, ax, ay };
    zoomRef.current = clamped;
    setZoomState(clamped);
  }, []);
  useLayoutEffect(() => {
    const p = pending.current; const el = scroller.current;
    pending.current = undefined;
    if (!p || !el) return;
    el.scrollLeft = zoom === 1 ? 0 : (p.left + p.ax) * p.r - p.ax;
    el.scrollTop = (p.top + p.ay) * p.r - p.ay;
  }, [zoom]);

  // Pinch (ctrl+wheel) and keyboard zoom.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      applyZoom(wheelZoom(zoomRef.current, e.deltaY), { x: e.clientX - rect.left, y: e.clientY - rect.top });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [applyZoom, status.kind]);
  useEffect(() => {
    // Whether this viewer is what the user is looking at: focus is inside it, in its dialog, or nowhere in particular.
    const mine = () => {
      const active = document.activeElement;
      const dialog = root.current?.closest('[role="dialog"]');
      return !active || active === document.body || !!root.current?.contains(active) || !!dialog?.contains(active);
    };
    const run = (command: ZoomCommand) => {
      if (!mine()) return false;
      if (command === 'in') applyZoom(stepZoom(zoomRef.current, 1));
      else if (command === 'out') applyZoom(stepZoom(zoomRef.current, -1));
      else applyZoom(1);
      return true;
    };
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const command: ZoomCommand | null = e.key === '+' || e.key === '=' ? 'in' : e.key === '-' || e.key === '_' ? 'out' : e.key === '0' ? 'reset' : null;
      if (!command || !run(command)) return;
      e.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    // View > Zoom In/Out/Actual Size (Cmd+= / Cmd+- / Cmd+0) reach us as a command: the PDF in view keeps the keys.
    const unregister = registerLocalZoom(run);
    return () => { document.removeEventListener('keydown', onKey); unregister(); };
  }, [applyZoom]);

  // Touch: two-finger pinch and double-tap (pointer events; the scroller allows only native pan).
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number } | undefined>(undefined);
  const tap = useRef<{ time: number; x: number; y: number } | undefined>(undefined);
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.current.size === 2) {
      const [a, b] = [...touches.current.values()];
      pinch.current = { dist: Math.hypot(a!.x - b!.x, a!.y - b!.y) };
    }
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (e.pointerType !== 'touch' || !touches.current.has(e.pointerId)) return;
    touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.current.size !== 2 || !pinch.current) return;
    const [a, b] = [...touches.current.values()];
    const dist = Math.hypot(a!.x - b!.x, a!.y - b!.y);
    if (pinch.current.dist > 0 && dist > 0) {
      const rect = scroller.current!.getBoundingClientRect();
      applyZoom(zoomRef.current * (dist / pinch.current.dist), { x: (a!.x + b!.x) / 2 - rect.left, y: (a!.y + b!.y) / 2 - rect.top });
    }
    pinch.current = { dist };
  };
  const endPointer = (e: React.PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    const wasPinch = touches.current.size > 1;
    const down = touches.current.get(e.pointerId);
    touches.current.delete(e.pointerId);
    pinch.current = undefined;
    if (wasPinch || e.type === 'pointercancel' || !down) { tap.current = undefined; return; }
    const now = Date.now(); const last = tap.current;
    if (last && now - last.time < 300 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 30) {
      const rect = scroller.current!.getBoundingClientRect();
      applyZoom(zoomRef.current > 1.05 ? 1 : DOUBLE_TAP_ZOOM, { x: e.clientX - rect.left, y: e.clientY - rect.top });
      tap.current = undefined;
    } else tap.current = { time: now, x: e.clientX, y: e.clientY };
  };

  const raf = useRef(0);
  const onScroll = () => {
    if (raf.current) return;
    raf.current = requestAnimationFrame(() => { raf.current = 0; if (scroller.current) setScrollTop(scroller.current.scrollTop); });
  };
  useEffect(() => () => { if (raf.current) cancelAnimationFrame(raf.current); }, []);

  const onPageFailed = useCallback((page: number, error: unknown) => {
    console.error('[PdfViewer]', { event: 'pdf_viewer_page_render_failed', name, page, error: errorMessage(error) });
    setPageError(`Page ${page} could not be drawn: ${errorMessage(error)}`);
  }, [name]);

  const pageCount = sizes.length;
  const current = currentPage(layout, scrollTop, box.height);
  const near = useMemo(() => new Set(pagesWithin(layout, scrollTop, box.height, box.height)), [layout, scrollTop, box.height]);
  const far = useMemo(() => new Set(pagesWithin(layout, scrollTop, box.height, box.height * 3)), [layout, scrollTop, box.height]);
  const jump = (n: number) => scroller.current?.scrollTo({ top: Math.max(0, (layout.tops[n - 1] ?? 0) - PAGE_PAD) });

  const actions = <>
    {onOpenExternally && <button type="button" className="pdf-viewer-button" onClick={onOpenExternally}><ExternalLink size={14} />Open in default app</button>}
    {onShare && <button type="button" className="pdf-viewer-button" onClick={onShare}><Share2 size={14} />Share</button>}
  </>;

  if (status.kind === 'error') {
    return <div ref={root} className={`pdf-viewer ${className ?? ''}`} data-testid="pdf-viewer"><div className="pdf-viewer-error" role="alert">
      <strong>Couldn&apos;t open this PDF</strong>
      <span>{PDF_FAILURE_TEXT[status.reason]}</span>
      <small>{name}: {status.message}</small>
      {(onOpenExternally || onShare) && <div className="pdf-viewer-error-actions">{actions}</div>}
    </div></div>;
  }

  return <div ref={root} className={`pdf-viewer ${className ?? ''}`} data-testid="pdf-viewer">
    <div className="pdf-viewer-toolbar" role="toolbar" aria-label="PDF controls">
      <span className="pdf-viewer-name" title={name}>{name}</span>
      {status.kind === 'ready' && <>
        <span className="pdf-viewer-pages" data-testid="pdf-pages">
          <input
            aria-label="Page number" inputMode="numeric" className="pdf-viewer-page-input" value={draft ?? String(current)}
            onFocus={e => e.currentTarget.select()} onChange={e => setDraft(e.target.value)} onBlur={() => setDraft(null)}
            onKeyDown={e => { if (e.key === 'Enter') { const n = parsePageInput(draft ?? '', pageCount); if (n) jump(n); setDraft(null); e.currentTarget.blur(); } else if (e.key === 'Escape') setDraft(null); }}
          />
          <span> / {pageCount}</span>
        </span>
        <span className="pdf-viewer-zoom">
          <button type="button" className="pdf-viewer-button" aria-label="Zoom out" onClick={() => applyZoom(stepZoom(zoomRef.current, -1))}><Minus size={14} /></button>
          <button type="button" className="pdf-viewer-button pdf-viewer-fit" title="Fit width" aria-label="Fit width" onClick={() => applyZoom(1)}>{zoom === 1 ? 'Fit width' : `${Math.round(zoom * 100)}%`}</button>
          <button type="button" className="pdf-viewer-button" aria-label="Zoom in" onClick={() => applyZoom(stepZoom(zoomRef.current, 1))}><Plus size={14} /></button>
        </span>
        {actions}
      </>}
    </div>
    {pageError && <div className="pdf-viewer-banner" role="alert">{pageError}</div>}
    <div
      ref={scroller} className="pdf-viewer-scroller" onScroll={onScroll} tabIndex={0} aria-label={`${name} pages`}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endPointer} onPointerCancel={endPointer}
    >
      {status.kind === 'loading' ? <p className="pdf-viewer-loading" role="status">Opening PDF…</p>
        : <div className="pdf-viewer-inner" style={{ width: innerWidth, height: layout.total }}>
          {renderScale !== undefined && sizes.map((_, i) => <PdfPageView
            key={i} doc={status.doc} index={i} left={(innerWidth - layout.widths[i]!) / 2} top={layout.tops[i]!} width={layout.widths[i]!} height={layout.heights[i]!}
            renderScale={renderScale} near={near.has(i)} far={far.has(i)} onFailed={onPageFailed}
          />)}
        </div>}
    </div>
  </div>;
}
