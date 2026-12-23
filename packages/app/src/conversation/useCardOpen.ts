import { useCallback, useEffect, useRef, useState, type MouseEvent, type SyntheticEvent } from 'react';
import { prefersReducedMotion } from '../motion/scroll-behavior';
import { haptic } from '../mobile/native-shell';

/** How long a closing card keeps its body mounted so the collapse transition has something to shrink (matches `--card-expand`). */
export const CARD_COLLAPSE_MS = 210;
/** Duration and easing of the portable (script-driven) expand/collapse; same values as the CSS path (`--card-expand`, `--bubble-ease`). */
export const CARD_EXPAND_MS = 200;
const CARD_EASE = 'cubic-bezier(.2, .8, .2, 1)';

let nativeExpand: boolean | undefined;
/** Browsers whose CSS animates `<details>` content (`::details-content` + `interpolate-size`) need no script. iOS WebKit lacks one of the two, so cards snapped there. */
export function nativeCardExpand(): boolean {
  if (nativeExpand === undefined) {
    nativeExpand = typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
      && CSS.supports('selector(::details-content)') && CSS.supports('interpolate-size', 'allow-keywords');
  }
  return nativeExpand;
}

/** Pure decision: the script-driven height animation runs only without the native CSS path, with Web Animations available, and without Reduce Motion. */
export const scriptedExpand = (native: boolean, reduced: boolean, canAnimate: boolean) => !native && !reduced && canAnimate;

type Motion = { anim?: Animation; closing: boolean; expandOnMount: boolean; unmountNow: boolean; details?: HTMLDetailsElement };

/**
 * Open state for a lazily mounted `<details>` body. Opening mounts the body at once; closing keeps it mounted for `CARD_COLLAPSE_MS` so the height and
 * fade transition can play, and reopening during that time cancels the unmount (interruptible). Under Reduce Motion the body unmounts at once.
 *
 * Where the CSS path is unavailable (iOS WebKit) the third return value drives the same ~200 ms height + opacity motion with the Web Animations API on the
 * body box: attach `bodyRef` to the single wrapper element around the body and spread `onClick` on the `<details>`. The click handler also fires the native
 * selection haptic (no-op outside the native shell). A click on the summary of an open card is held (preventDefault) while the body shrinks, then the card
 * closes; clicking again mid-way animates back open from the current height.
 */
export function useCardOpen(collapseMs: number = CARD_COLLAPSE_MS) {
  const [mounted, setMounted] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const body = useRef<HTMLElement | null>(null);
  const motion = useRef<Motion>({ closing: false, expandOnMount: false, unmountNow: false }).current;
  useEffect(() => () => { clearTimeout(timer.current); motion.anim?.cancel(); }, [motion]);

  /** Animates the body box (height, vertical padding, opacity) between its current state and collapsed / natural, from wherever an earlier run left it. */
  const run = useCallback((el: HTMLElement, target: 'open' | 'closed', fresh: boolean) => {
    const live = getComputedStyle(el); // includes an animation still in flight
    const current = fresh ? 0 : el.getBoundingClientRect().height, padTop = fresh ? 0 : parseFloat(live.paddingTop) || 0, padBottom = fresh ? 0 : parseFloat(live.paddingBottom) || 0;
    motion.anim?.cancel(); motion.anim = undefined;
    const natural = el.scrollHeight, rest = getComputedStyle(el), restTop = parseFloat(rest.paddingTop) || 0, restBottom = parseFloat(rest.paddingBottom) || 0;
    const from = target === 'closed' && fresh ? natural : current, to = target === 'open' ? natural : 0;
    if (!natural || from === to) { if (target === 'closed') { motion.closing = false; motion.unmountNow = true; if (motion.details) motion.details.open = false; } return; }
    el.style.overflow = 'hidden';
    const anim = el.animate(
      [{ height: `${from}px`, opacity: from / natural, paddingTop: `${padTop}px`, paddingBottom: `${padBottom}px` },
        { height: `${to}px`, opacity: to / natural, paddingTop: `${target === 'open' ? restTop : 0}px`, paddingBottom: `${target === 'open' ? restBottom : 0}px` }],
      { duration: CARD_EXPAND_MS, easing: CARD_EASE, fill: target === 'closed' ? 'forwards' : 'none' },
    );
    motion.anim = anim;
    anim.onfinish = () => {
      if (motion.anim !== anim) return;
      motion.anim = undefined; el.style.overflow = '';
      if (target === 'closed') { motion.closing = false; motion.unmountNow = true; if (motion.details) motion.details.open = false; anim.cancel(); }
    };
  }, [motion]);

  const bodyRef = useCallback((el: HTMLElement | null) => {
    body.current = el;
    if (el && motion.expandOnMount) { motion.expandOnMount = false; run(el, 'open', true); }
  }, [motion, run]);

  const onToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    clearTimeout(timer.current);
    if (event.currentTarget.open) {
      motion.closing = false;
      setMounted(true);
      // Reopened while the body was still mounted: it will not remount, so start the expand here.
      if (motion.expandOnMount && body.current) { motion.expandOnMount = false; run(body.current, 'open', true); }
    } else if (motion.unmountNow) { motion.unmountNow = false; setMounted(false); } // the scripted collapse already played
    else if (collapseMs > 0 && !prefersReducedMotion()) timer.current = setTimeout(() => setMounted(false), collapseMs);
    else setMounted(false);
  };

  const onClick = (event: MouseEvent<HTMLDetailsElement>) => {
    const details = event.currentTarget;
    const summary = (event.target as Element | null)?.closest?.('summary');
    if (!summary || summary.parentElement !== details) return; // clicks inside the body or on a nested card's summary
    haptic();
    const el = body.current;
    if (!scriptedExpand(nativeCardExpand(), prefersReducedMotion(), typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.animate === 'function')) return;
    if (!details.open) { motion.expandOnMount = true; return; }
    if (!el) return;
    event.preventDefault(); // hold the card open while the body shrinks
    motion.details = details;
    if (motion.closing) { motion.closing = false; run(el, 'open', false); }
    else { motion.closing = true; run(el, 'closed', false); }
  };

  return [mounted, onToggle, { bodyRef, onClick }] as const;
}
