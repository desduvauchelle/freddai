import { useEffect } from 'react';
import { getOpenModalCount, subscribeOpenModals } from '@freddai/ui/lib/modal-registry';
import { onWebOverlayClosed, setWebOverlay } from './native-shell';

export const WEB_OVERLAY_CLASS = 'native-web-overlay';

/**
 * Keeps the native webview lifted exactly while a web modal (Sheet/Dialog) is mounted.
 * Transitions are serialized and always converge to the latest desired state. A native failure is logged
 * loudly (`[web-overlay] failed`) and the modal keeps working un-lifted (clipped to the thread sheet).
 */
export function createWebOverlayController(opts: {
  setOverlay: (open: boolean) => Promise<void>;
  root?: HTMLElement;
  getCount?: () => number;
  subscribe?: (listener: (count: number) => void) => () => void;
  /** Registers a handler for native closing the overlay on its own; returns an unsubscribe. */
  onNativeClosed?: (handler: (reason: string) => void) => () => void;
}): () => void {
  const root = opts.root ?? document.documentElement;
  const getCount = opts.getCount ?? getOpenModalCount;
  const subscribe = opts.subscribe ?? subscribeOpenModals;
  let handled = false;  // last desired state the worker processed
  let attempted = false; // native may be lifted (a lift was requested and not yet undone)
  let running = false;
  let disposed = false;
  let closedEpoch = 0; // bumps whenever native closes the overlay by itself
  const want = () => !disposed && getCount() > 0;

  const run = async () => {
    if (running) return;
    running = true;
    try {
      while (handled !== want()) {
        const target = want();
        handled = target;
        if (target) {
          attempted = true;
          const epoch = closedEpoch;
          try {
            await opts.setOverlay(true);
            if (want() && epoch === closedEpoch) root.classList.add(WEB_OVERLAY_CLASS);
          } catch (error) {
            console.error('[web-overlay] failed', error);
          }
        } else {
          root.classList.remove(WEB_OVERLAY_CLASS);
          if (attempted) {
            attempted = false;
            try { await opts.setOverlay(false); } catch (error) { console.error('[web-overlay] failed', error); }
          }
        }
      }
    } finally {
      running = false;
    }
  };

  const unsubscribe = subscribe(() => { void run(); });
  // Native closed the overlay itself (restoreShell, expandThread, ...): the webview is back in the shell, so un-hide the page.
  // Not re-lifted while modals stay open (avoids fighting native); the next 0 -> >=1 transition lifts again.
  const unlistenNative = opts.onNativeClosed?.(reason => {
    console.warn('[web-overlay] closed by native', reason);
    closedEpoch++;
    attempted = false;
    root.classList.remove(WEB_OVERLAY_CLASS);
  });
  void run();
  return () => {
    unsubscribe();
    unlistenNative?.();
    disposed = true;
    root.classList.remove(WEB_OVERLAY_CLASS);
    if (attempted) { attempted = false; opts.setOverlay(false).catch(error => console.error('[web-overlay] failed', error)); }
  };
}

export function useWebOverlay(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    return createWebOverlayController({
      setOverlay: setWebOverlay,
      onNativeClosed: handler => {
        let off: (() => void) | null = null;
        let cancelled = false;
        void onWebOverlayClosed(handler).then(unlisten => { if (cancelled) unlisten(); else off = unlisten; }).catch(error => console.error('[web-overlay] listen failed', error));
        return () => { cancelled = true; off?.(); };
      },
    });
  }, [enabled]);
}
