/**
 * Height the mini office may size itself against. In the iOS/Android native shell the web view is exactly as tall as
 * the office card the native dashboard reserves for it, so `innerHeight` just echoes the card's own height back and
 * the office grows (or shrinks) on every report. On touch devices the physical screen height is the stable reference.
 */
export function stableViewportHeight(): number {
  if (typeof window === "undefined") return 900;
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const screenH = window.screen?.height || 0;
  return coarse && screenH > 0 ? screenH : window.innerHeight;
}
