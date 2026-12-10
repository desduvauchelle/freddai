import { useLayoutEffect, type RefObject } from "react";

export interface FlipEnterOpts {
  /** Viewport point (CSS px) the element flies in from. Without it: a simple rise + fade. */
  from?: { x: number; y: number };
  enabled?: boolean;
  /** Main flight duration in ms (default 380 with `from`, 240 without). */
  duration?: number;
  /** Stagger before the entry starts, ms. */
  delay?: number;
  /** Runs once the entry (flight/rise) has landed, before the squash. */
  onArrive?: (el: HTMLElement) => void;
}

const EXPO = "cubic-bezier(.16, 1, .3, 1)";
const POP = "cubic-bezier(.34, 1.56, .64, 1)";

function reducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** FLIP entry for a freshly mounted element: measure its final rect, animate from the drop point (or rise), then squash-and-stretch.
 * Reduced motion: a 120ms fade only, no transform. Uses the Web Animations API. */
export function useFlipEnter(ref: RefObject<HTMLElement | null>, opts: FlipEnterOpts = {}): void {
  const { enabled = true } = opts;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el || typeof el.animate !== "function") return;
    const { from, duration, delay = 0, onArrive } = opts;
    if (reducedMotion()) {
      el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "linear", delay });
      onArrive?.(el);
      return;
    }
    let keyframes: Keyframe[];
    if (from) {
      const r = el.getBoundingClientRect();
      const dx = from.x - (r.left + r.width / 2), dy = from.y - (r.top + r.height / 2);
      keyframes = [
        { transform: `translate(${dx}px, ${dy}px) scale(.55)`, filter: "brightness(1.9)", opacity: 0 },
        { opacity: 1, offset: 0.12 },
        { transform: "none", filter: "brightness(1)", opacity: 1 },
      ];
    } else {
      keyframes = [{ transform: "translateY(8px)", opacity: 0 }, { transform: "none", opacity: 1 }];
    }
    const flight = el.animate(keyframes, { duration: duration ?? (from ? 380 : 240), easing: EXPO, delay, fill: "backwards" });
    let cancelled = false;
    const arrive = () => {
      if (cancelled) return;
      el.animate([{ transform: "scale(1.08, .92)" }, { transform: "none" }], { duration: 220, easing: POP });
      onArrive?.(el);
    };
    if (flight.finished) void flight.finished.then(arrive, () => undefined); else arrive();
    return () => { cancelled = true; };
    // Entry plays once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
