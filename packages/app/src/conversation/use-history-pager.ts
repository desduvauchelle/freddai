import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Pages one request may load while they draw nothing (60 raw messages each): a Master Chief wake turn is about a hundred rows the chat hides. */
export const HIDDEN_PAGE_LIMIT = 5;
/** Growth under this many px means the page drew nothing the reader can see. */
const VISIBLE_GROWTH = 24;
/** Wheel events closer together than this are one scroll (a trackpad flick and its momentum). */
export const WHEEL_QUIET_MS = 200;
const SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home', ' ']);

/**
 * Older-history paging for every transcript (iPhone, iPad, Android, browser, desktop). Scroll events never load by themselves: a flick sends dozens of them, and
 * the prepend's own re-anchoring sends more. A user gesture (touch, wheel, scroll key, scrollbar) arms one load; the first scroll near the top spends it. Gestures made
 * while a load runs join it, so a page landing under a moving finger cannot start the next one. The next deliberate gesture loads again.
 * One load goes on past pages that draw nothing, up to HIDDEN_PAGE_LIMIT, so a gesture is not spent on rows the chat hides.
 */
export function useHistoryPager(viewport: RefObject<HTMLElement | null>, threadId: string | undefined, history: { hasOlder: boolean; loadOlder: () => Promise<boolean> }) {
  const [paging, setPaging] = useState(false);
  const latest = useRef(history); latest.current = history;
  const gate = useRef({ armed: false, busy: null as Promise<void> | null, lastWheel: -Infinity });
  useLayoutEffect(() => { gate.current = { armed: false, busy: null, lastWheel: -Infinity }; setPaging(false); }, [threadId]);
  useEffect(() => {
    // Listened to on the window: the viewport element comes and goes with the screens.
    const inside = (event: Event) => {
      const el = viewport.current, target = event.target;
      return !!el && target instanceof Node && (el.closest('[data-slot="scroll-area"]') ?? el).contains(target);
    };
    const arm = () => { if (!gate.current.busy) gate.current.armed = true; };
    const onPointer = (event: Event) => { if (inside(event)) arm(); };
    const onKey = (event: KeyboardEvent) => { if (SCROLL_KEYS.has(event.key) && (event.target === document.body || inside(event))) arm(); };
    const onWheel = (event: WheelEvent) => {
      if (!inside(event)) return;
      const el = viewport.current!, quiet = event.timeStamp - gate.current.lastWheel > WHEEL_QUIET_MS;
      gate.current.lastWheel = event.timeStamp;
      // Still wheeling, but a whole screen clear of the top: getting back up there is a real scroll through the page that landed.
      if (quiet || el.scrollTop > el.clientHeight + 240) arm();
    };
    const options = { capture: true, passive: true } as const;
    window.addEventListener('touchstart', onPointer, options); window.addEventListener('pointerdown', onPointer, options);
    window.addEventListener('keydown', onKey, options); window.addEventListener('wheel', onWheel, options);
    return () => {
      window.removeEventListener('touchstart', onPointer, options); window.removeEventListener('pointerdown', onPointer, options);
      window.removeEventListener('keydown', onKey, options); window.removeEventListener('wheel', onWheel, options);
    };
  }, [viewport]);
  /** Loads older messages now (the button, "Try again"). A call during a load joins it. */
  const load = useCallback((): Promise<void> => {
    const own = gate.current;
    if (own.busy) return own.busy;
    own.armed = false; setPaging(true);
    const run = (async () => {
      try {
        for (let page = 1; page <= HIDDEN_PAGE_LIMIT; page++) {
          const height = viewport.current?.scrollHeight ?? 0;
          const added = await latest.current.loadOlder();
          const el = viewport.current;
          if (!added || gate.current !== own || !latest.current.hasOlder) return;
          if (!el || !el.clientHeight || el.scrollHeight - height >= VISIBLE_GROWTH) return;
        }
      } finally {
        if (gate.current === own) { own.busy = null; own.armed = false; setPaging(false); }
      }
    })();
    own.busy = run;
    return run;
  }, [viewport]);
  /** The transcript was scrolled up to near its top: loads once per gesture. */
  const reachedTop = useCallback(() => { if (gate.current.armed && !gate.current.busy) void load(); }, [load]);
  return { paging, load, reachedTop };
}
