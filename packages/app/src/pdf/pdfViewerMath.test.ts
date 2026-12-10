import { describe, expect, it } from 'vitest';
import {
  FALLBACK_WIDTH, MAX_ZOOM, MIN_ZOOM, PAGE_GAP, PAGE_PAD, canvasBacking, clampZoom, currentPage, fitScale, layoutPages, pagesWithin, parsePageInput, pdfFailureReason, stepZoom, wheelZoom,
} from './pdfViewerMath';

describe('fitScale', () => {
  it('fills the container minus padding on both sides', () => {
    expect(fitScale(1000, 500)).toBeCloseTo((1000 - PAGE_PAD * 2) / 500);
    expect(fitScale(390, 612) * 612 + PAGE_PAD * 2).toBeCloseTo(390);
  });
  it('falls back for an unmeasured container and degenerate pages', () => {
    expect(fitScale(0, 600)).toBeCloseTo((FALLBACK_WIDTH - PAGE_PAD * 2) / 600);
    expect(fitScale(100, 0)).toBe(1);
    expect(fitScale(10, 600)).toBe(1);
  });
});

describe('zoom clamping', () => {
  it('clamps to 50%..500% and rejects NaN', () => {
    expect(clampZoom(0.1)).toBe(MIN_ZOOM);
    expect(clampZoom(99)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
  });
  it('steps and wheel-zooms within range', () => {
    expect(stepZoom(1, 1)).toBeGreaterThan(1);
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
    expect(wheelZoom(1, -10)).toBeGreaterThan(1);
    expect(wheelZoom(1, 10)).toBeLessThan(1);
    expect(wheelZoom(4, -1000)).toBe(MAX_ZOOM);
  });
});

describe('layout and current page', () => {
  const layout = layoutPages([{ width: 100, height: 200 }, { width: 100, height: 200 }, { width: 150, height: 100 }], 2);
  it('stacks pages with padding and gaps', () => {
    expect(layout.tops).toEqual([PAGE_PAD, PAGE_PAD + 400 + PAGE_GAP, PAGE_PAD + 800 + PAGE_GAP * 2]);
    expect(layout.maxWidth).toBe(300);
    expect(layout.total).toBe(PAGE_PAD + 400 + PAGE_GAP + 400 + PAGE_GAP + 200 + PAGE_PAD);
  });
  it('picks the page with the most visible area', () => {
    expect(currentPage(layout, 0, 300)).toBe(1);
    expect(currentPage(layout, layout.tops[1]! - 50, 300)).toBe(2);
    expect(currentPage(layout, layout.tops[1]! + 100, 300)).toBe(2);
    expect(currentPage(layout, layout.tops[2]!, 100)).toBe(3);
  });
  it('lists pages within a margin of the viewport', () => {
    expect(pagesWithin(layout, 0, 100, 0)).toEqual([0]);
    expect(pagesWithin(layout, 0, 100, 500)).toEqual([0, 1]);
    expect(pagesWithin(layout, 0, 100, 5000)).toEqual([0, 1, 2]);
  });
});

describe('canvasBacking and page input', () => {
  it('multiplies by device pixel ratio and caps huge canvases', () => {
    expect(canvasBacking(400, 500, 2)).toMatchObject({ width: 800, height: 1000, ratio: 2 });
    const big = canvasBacking(5000, 7000, 2);
    expect(big.width * big.height).toBeLessThanOrEqual(24_000_000 * 1.01);
  });
  it('parses and clamps the jump field', () => {
    expect(parsePageInput(' 7 ', 12)).toBe(7);
    expect(parsePageInput('99', 12)).toBe(12);
    expect(parsePageInput('0', 12)).toBe(1);
    expect(parsePageInput('abc', 12)).toBeUndefined();
  });
});

describe('pdfFailureReason', () => {
  it('maps pdf.js exception names', () => {
    expect(pdfFailureReason({ name: 'PasswordException', message: 'No password given' })).toBe('password');
    expect(pdfFailureReason({ name: 'InvalidPDFException', message: 'Invalid PDF structure.' })).toBe('damaged');
    expect(pdfFailureReason({ name: 'MissingPDFException' })).toBe('missing');
    expect(pdfFailureReason(new Error('boom'))).toBe('unknown');
    expect(pdfFailureReason(new Error('x'), 0)).toBe('empty');
  });
});
