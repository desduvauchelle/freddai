import { useEffect, useRef, useState } from "react";

/** Characters revealed per second when only a sliver is pending (a calm reading pace). */
const MIN_CPS = 90;
/** Share of the backlog revealed per second: the larger the pending chunk, the faster it drains (exponential catch-up). */
const CATCH_UP_RATE = 9;
/** Once the stream has ended, drain the rest at least this fast so the tail never lingers. */
const FINISH_RATE = 18;
const MAX_FRAME_MS = 64;

/** Reveal length after one frame of `dt` ms. Exported for tests. */
export function nextRevealLength(revealed: number, target: string, dt: number, streaming: boolean): number {
  const backlog = target.length - revealed;
  if (backlog <= 0) return target.length;
  const seconds = Math.min(dt, MAX_FRAME_MS) / 1000;
  const rate = streaming ? CATCH_UP_RATE : FINISH_RATE;
  const step = Math.max(MIN_CPS * seconds, backlog * (1 - Math.exp(-rate * seconds)));
  let next = Math.min(target.length, revealed + Math.max(1, Math.round(step)));
  // Snap forward to the end of the current word so a half-word never shows (unless the word is still arriving).
  if (next < target.length && !/\s/.test(target[next - 1] ?? " ")) {
    const space = target.slice(next).search(/\s/);
    if (space >= 0 && space <= 12) next += space;
    else if (streaming && space < 0) next = Math.max(revealed, target.lastIndexOf(" ", next) + 1) || next;
  }
  return Math.min(target.length, next);
}

const reducedMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Paces streamed text: returns a prefix of `target` that chases it frame by frame, gently for a trickle and
 * exponentially fast for a big chunk. Text that is not streaming at mount (history) is returned as is.
 * A target that is not an extension of the previous one (edit or replace) snaps. When streaming ends the rest drains
 * quickly, then the exact target is returned.
 */
export function useSmoothStreamText(target: string, streaming: boolean): string {
  const animate = useRef(streaming);
  if (streaming) animate.current = true;
  const [shown, setShown] = useState(target.length);
  const state = useRef({ revealed: target.length, prev: target });
  const latest = useRef({ target, streaming });
  latest.current = { target, streaming };

  // Snap on non-extension edits and when the pacing never applied (history) before painting.
  const s = state.current;
  if (!target.startsWith(s.prev)) { s.revealed = target.length; }
  else if (!animate.current) s.revealed = target.length;
  s.prev = target;
  const revealed = Math.min(s.revealed, target.length);

  useEffect(() => {
    if (!animate.current || reducedMotion()) { state.current.revealed = target.length; setShown(target.length); return; }
    if (state.current.revealed >= target.length) { setShown(target.length); return; }
    let raf = 0, last = performance.now();
    const tick = (now: number) => {
      const { target: t, streaming: live } = latest.current;
      const next = nextRevealLength(state.current.revealed, t, now - last, live);
      last = now;
      state.current.revealed = next;
      setShown(next);
      if (next < t.length) raf = requestAnimationFrame(tick);
      else raf = 0;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, streaming]);

  if (!animate.current || reducedMotion()) return target;
  return revealed >= target.length ? target : target.slice(0, Math.min(revealed, target.length));
}
