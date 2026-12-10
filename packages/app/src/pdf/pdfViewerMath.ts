/** Pure geometry and error helpers for PdfViewer, kept free of React and pdf.js so they can be unit tested. */

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 5;
export const ZOOM_STEP = 1.25;
export const DOUBLE_TAP_ZOOM = 2;
export const PAGE_PAD = 12;
export const PAGE_GAP = 12;
export const FALLBACK_WIDTH = 600;

export type PageSize = { width: number; height: number };

export const clampZoom = (zoom: number) => (Number.isFinite(zoom) ? Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom)) : 1);

/** CSS scale at which the widest page exactly fills the container minus side padding. */
export function fitScale(containerWidth: number, pageWidth: number, pad = PAGE_PAD) {
  const available = (containerWidth > 0 ? containerWidth : FALLBACK_WIDTH) - pad * 2;
  if (!(pageWidth > 0) || available <= 0) return 1;
  return available / pageWidth;
}

/** Zoom after a button/keyboard step (direction +1 / -1), snapped to the step ladder and clamped. */
export const stepZoom = (zoom: number, direction: 1 | -1) => clampZoom(direction > 0 ? zoom * ZOOM_STEP : zoom / ZOOM_STEP);

/** Zoom factor from a ctrl+wheel (trackpad pinch) delta. */
export const wheelZoom = (zoom: number, deltaY: number) => clampZoom(zoom * Math.exp(-deltaY * 0.01));

export type PageLayout = { tops: number[]; heights: number[]; widths: number[]; total: number; maxWidth: number };

/** Stacks pages vertically at `scale`, with PAGE_PAD above the first and PAGE_GAP between pages. */
export function layoutPages(sizes: PageSize[], scale: number): PageLayout {
  const tops: number[] = []; const heights: number[] = []; const widths: number[] = [];
  let y = PAGE_PAD; let maxWidth = 0;
  for (const size of sizes) {
    const w = size.width * scale; const h = size.height * scale;
    tops.push(y); heights.push(h); widths.push(w);
    y += h + PAGE_GAP; maxWidth = Math.max(maxWidth, w);
  }
  return { tops, heights, widths, total: y - PAGE_GAP + PAGE_PAD, maxWidth };
}

/** 1-based page that occupies the most of the viewport [scrollTop, scrollTop + viewHeight]; ties go to the earlier page. */
export function currentPage(layout: Pick<PageLayout, 'tops' | 'heights'>, scrollTop: number, viewHeight: number) {
  let best = 0; let bestArea = -1;
  for (let i = 0; i < layout.tops.length; i++) {
    const top = layout.tops[i]!; const bottom = top + layout.heights[i]!;
    if (top >= scrollTop + viewHeight) break;
    const area = Math.min(bottom, scrollTop + viewHeight) - Math.max(top, scrollTop);
    if (area > bestArea) { bestArea = area; best = i; }
  }
  return best + 1;
}

/** Indices of pages whose box lies within `margin` px of the viewport. */
export function pagesWithin(layout: Pick<PageLayout, 'tops' | 'heights'>, scrollTop: number, viewHeight: number, margin: number) {
  const lo = scrollTop - margin; const hi = scrollTop + viewHeight + margin;
  const out: number[] = [];
  for (let i = 0; i < layout.tops.length; i++) {
    if (layout.tops[i]! + layout.heights[i]! >= lo && layout.tops[i]! <= hi) out.push(i);
  }
  return out;
}

/** Backing-store dimensions for a page, reducing the pixel ratio if the canvas would exceed `maxPixels`. */
export function canvasBacking(cssWidth: number, cssHeight: number, dpr: number, maxPixels = 24_000_000) {
  let ratio = Math.max(1, dpr);
  const area = cssWidth * cssHeight * ratio * ratio;
  if (area > maxPixels) ratio = Math.max(0.5, Math.sqrt(maxPixels / (cssWidth * cssHeight)));
  return { width: Math.max(1, Math.round(cssWidth * ratio)), height: Math.max(1, Math.round(cssHeight * ratio)), ratio };
}

/** Parses the jump-to-page field: integer clamped to 1..pageCount, or undefined when not a number. */
export function parsePageInput(value: string, pageCount: number) {
  const n = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(n) || pageCount < 1) return undefined;
  return Math.min(pageCount, Math.max(1, n));
}

export type PdfFailureReason = 'damaged' | 'password' | 'empty' | 'missing' | 'unknown';

/** Maps a pdf.js rejection (by exception name) or a zero-page document to a stable reason. */
export function pdfFailureReason(error: unknown, pageCount?: number): PdfFailureReason {
  if (pageCount === 0) return 'empty';
  const name = typeof error === 'object' && error && 'name' in error ? String((error as { name: unknown }).name) : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (name === 'PasswordException') return 'password';
  if (name === 'InvalidPDFException' || name === 'FormatError' || /invalid pdf|not a pdf|bad xref|xref/i.test(message)) return 'damaged';
  if (name === 'MissingPDFException' || name === 'ResponseException' || name === 'UnexpectedResponseException') return 'missing';
  return 'unknown';
}

export const PDF_FAILURE_TEXT: Record<PdfFailureReason, string> = {
  damaged: 'The file is damaged or is not a PDF.',
  password: 'The PDF is password-protected.',
  empty: 'The PDF has no pages.',
  missing: 'The PDF data could not be read.',
  unknown: 'Something went wrong while reading the PDF.',
};
