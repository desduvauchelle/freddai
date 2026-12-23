import { useCallback, useEffect, useRef, useState } from 'react';
import { jsTrace } from './js-trace';

const KEY = 'freddai.companion.officeHeight';
export const DEFAULT_OFFICE_HEIGHT = 240;
/** Measures this close (px) to the applied height are layout jitter (`Math.ceil` of a fractional height), not a resize. */
const SAME_WITHIN_PX = 1;
/** Measures arrive in bursts at mount (synchronous bind, then the ResizeObserver's first callback, sometimes a transient in between); only the last one of a burst counts. */
export const OFFICE_HEIGHT_SETTLE_MS = 80;

function restore(): number {
  try { const saved = Number(localStorage.getItem(KEY)); return saved >= 120 && saved <= 1200 ? saved : DEFAULT_OFFICE_HEIGHT; } catch { return DEFAULT_OFFICE_HEIGHT; }
}

/**
 * The Office height the native shell sizes its web slot to. Starts at the last measured height (so the first native push already carries it,
 * not the 240 default), then follows measurements: a burst is coalesced to its last value, and a value within 1px of the applied one is ignored,
 * so a launch does not push several `workspaceHeight` variants that each rebuild the native dashboard for no visible change.
 */
export function useOfficeHeight(): [number, (measured: number) => void] {
  const [height, setHeightState] = useState(restore);
  const applied = useRef(height);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const settle = useCallback((measured: number) => {
    timer.current = undefined;
    const prior = applied.current;
    const ignored = Math.abs(measured - prior) <= SAME_WITHIN_PX;
    jsTrace(`office.height settled=${measured} applied=${prior} ${ignored ? 'ignored' : 'applied'}`);
    if (ignored) return;
    applied.current = measured; setHeightState(measured);
    try { localStorage.setItem(KEY, String(measured)); } catch { /* storage may be unavailable */ }
  }, []);
  const measure = useCallback((measured: number) => {
    jsTrace(`office.height measured=${measured} applied=${applied.current}`);
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => settle(measured), OFFICE_HEIGHT_SETTLE_MS);
  }, [settle]);
  useEffect(() => () => { if (timer.current !== undefined) clearTimeout(timer.current); }, []);
  return [height, measure];
}
