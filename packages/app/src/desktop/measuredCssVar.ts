import { useCallback, useRef } from "react";

/** Mirror an element's rendered height into a CSS variable on <html> so fixed-position siblings can stack against it. Returns the cleanup. */
export function observeHeightAsCssVar(element: HTMLElement, name: string, extra: (height: number) => number = h => h): () => void {
  const root = document.documentElement;
  const write = () => root.style.setProperty(name, `${extra(Math.round(element.getBoundingClientRect().height))}px`);
  write();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(write);
  observer?.observe(element);
  return () => { observer?.disconnect(); root.style.removeProperty(name); };
}

/** Callback ref: while the element is mounted, `name` on <html> holds its height. Safe to call before conditional returns. */
export function useHeightCssVar(name: string): (element: HTMLElement | null) => void {
  const cleanup = useRef<(() => void) | null>(null);
  return useCallback((element: HTMLElement | null) => {
    cleanup.current?.(); cleanup.current = null;
    if (element) cleanup.current = observeHeightAsCssVar(element, name);
  }, [name]);
}
