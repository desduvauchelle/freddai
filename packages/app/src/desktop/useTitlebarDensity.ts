import { useLayoutEffect, type RefObject } from "react";

/** Highest density level; see the `[data-density]` rules in desktop.css for what each level hides. */
export const MAX_TITLEBAR_DENSITY = 4;

/** The lowest level in 0..max for which `fits` is true, else max. */
export function pickDensity(fits: (level: number) => boolean, max: number): number {
  for (let level = 0; level <= max; level++) if (fits(level)) return level;
  return max;
}

/**
 * Keeps the toolbar from ever clipping: starts from density 0 and steps up while the header overflows.
 * Writes `data-density` straight onto the DOM node (no React state) so there is no flicker, and only observes size / child changes
 * (never attributes) so writing the attribute cannot retrigger itself. A no-op without ResizeObserver (jsdom): the attribute stays "0".
 */
export function useTitlebarDensity(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const header = ref.current;
    if (!header) return;
    header.dataset.density = "0";
    if (typeof ResizeObserver === "undefined") return;
    const overflows = () => header.scrollWidth > header.clientWidth + 0.5;
    const measure = () => {
      const level = pickDensity(next => { header.dataset.density = String(next); return !overflows(); }, MAX_TITLEBAR_DENSITY);
      header.dataset.density = String(level);
    };
    let frame = 0;
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); }); };
    measure();
    const resize = new ResizeObserver(schedule);
    resize.observe(header);
    const mutations = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(schedule);
    mutations?.observe(header, { childList: true, subtree: true, characterData: true });
    return () => { resize.disconnect(); mutations?.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [ref]);
}
