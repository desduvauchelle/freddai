import { useEffect } from 'react';
import { subscribeOpenModals } from '@freddai/ui/lib/modal-registry';
import { onWebOverlayClosed, setWebOverlay, type WebOverlayOptions } from './native-shell';
import { nativePlatform } from './native-platform';
import { fallBackToWebSheet, liveModals, overlayTarget, pruneFallback, setNativeSheetsActive } from './native-sheet';
import { SHEET_GHOST } from './CompanionSheet';

export const WEB_OVERLAY_CLASS = 'native-web-overlay';

/** Two painted frames, or 120 ms when the page is not being painted. */
const painted = () => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, 120);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
});

/**
 * Keeps the native webview lifted exactly while a web modal (Sheet/Dialog) is mounted: into a real iOS sheet for a companion sheet
 * (`sheets`), into a full-screen layer for anything else.
 * Transitions are serialized and always converge to the latest desired state. A native failure is logged
 * loudly (`[web-overlay] failed`) and the modal keeps working un-lifted (clipped to the thread sheet, with its close button).
 *
 * `<html data-native-sheet>` drives the hosted sheet's CSS: `open` and `closing` show it; without it, it is not painted.
 */
export function createWebOverlayController(opts: {
  setOverlay: (open: boolean, options?: WebOverlayOptions) => Promise<void>;
  root?: HTMLElement;
  /** The shell can host companion sheets (iOS). */
  sheets?: boolean;
  /** Registers a handler for native closing the overlay on its own; returns an unsubscribe. */
  onNativeClosed?: (handler: (reason: string) => void) => () => void;
}): () => void {
  const root = opts.root ?? document.documentElement;
  let handled = 'closed'; // key of the last desired state the worker processed
  let sentLocked = false;
  let attempted = false; // native may be lifted (a lift was requested and not yet undone)
  let running = false;
  let disposed = false;
  let swiped = false; // UIKit already took the sheet away
  let closedEpoch = 0; // bumps whenever native closes the overlay by itself
  setNativeSheetsActive(!!opts.sheets);
  const want = () => disposed ? { key: 'closed' as const } : overlayTarget();
  const send = async (open: boolean, options?: WebOverlayOptions) => {
    try { await (options ? opts.setOverlay(open, options) : opts.setOverlay(open)); return true; }
    catch (error) { console.error('[web-overlay] failed', error); return false; }
  };
  const clear = () => {
    root.classList.remove(WEB_OVERLAY_CLASS);
    delete root.dataset.nativeSheet;
    document.querySelectorAll(`.${SHEET_GHOST}`).forEach(ghost => ghost.remove());
  };

  const leave = async () => {
    const sheet = handled.startsWith('sheet:');
    handled = 'closed';
    if (sheet && attempted) {
      if (!swiped) { root.dataset.nativeSheet = 'closing'; await send(false); }
      swiped = false;
      // The page is back in the shell under a picture of the previous screen: draw it, then ask for the picture to go.
      clear();
      await painted();
    } else clear();
    if (attempted) { attempted = false; await send(false); }
  };

  const enter = async (target: ReturnType<typeof want>) => {
    handled = target.key;
    const epoch = closedEpoch;
    const current = () => want().key === target.key && epoch === closedEpoch;
    attempted = true;
    if (!('id' in target)) {
      if (await send(true) && current()) root.classList.add(WEB_OVERLAY_CLASS);
      return;
    }
    sentLocked = target.locked;
    if (!await send(true, { sheet: true, locked: target.locked })) {
      attempted = false;
      handled = 'cover'; // shown in place, as any modal is when lifting fails
      fallBackToWebSheet(target.id);
      return;
    }
    if (!current()) return;
    root.classList.add(WEB_OVERLAY_CLASS);
    root.dataset.nativeSheet = 'open';
    await painted();
    const now = want();
    if (current() && 'id' in now) { sentLocked = now.locked; await send(true, { sheet: true, locked: now.locked }); }
  };

  const run = async () => {
    if (running) return;
    running = true;
    try {
      for (;;) {
        pruneFallback();
        const target = want();
        if (swiped) await leave();
        else if (target.key !== handled) { if (handled !== 'closed') await leave(); else await enter(target); }
        else if ('id' in target && target.locked !== sentLocked) { sentLocked = target.locked; await send(true, { sheet: true, locked: target.locked }); }
        else break;
      }
    } finally {
      running = false;
    }
  };

  const unsubscribe = subscribeOpenModals(() => { void run(); });
  const unlistenNative = opts.onNativeClosed?.(reason => {
    if (reason === 'swipe') {
      const id = handled.startsWith('sheet:') ? handled.slice(6) : undefined;
      if (!id) return;
      closedEpoch++;
      swiped = true;
      liveModals().find(modal => modal.id === id)?.close?.();
      void run();
      return;
    }
    if (reason === 'swipe-attempt') {
      // Something is on top of the sheet: the swipe closes that. Dialogs have their own buttons, and a locked sheet is busy.
      const live = liveModals(), top = live[live.length - 1];
      if (live.length < 2 || top.kind !== 'sheet' || top.locked) return;
      if (top.close) top.close();
      else (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return;
    }
    // Native closed the overlay itself (restoreShell, expandThread, ...): the webview is back in the shell, so un-hide the page.
    // Not re-lifted while modals stay open (avoids fighting native); the next 0 -> >=1 transition lifts again.
    console.warn('[web-overlay] closed by native', reason);
    closedEpoch++;
    attempted = false;
    swiped = false;
    clear();
    if (handled.startsWith('sheet:')) { const id = handled.slice(6); handled = 'cover'; fallBackToWebSheet(id); }
  });
  void run();
  return () => {
    unsubscribe();
    unlistenNative?.();
    disposed = true;
    setNativeSheetsActive(false);
    clear();
    if (attempted) { attempted = false; void send(false).then(() => handled.startsWith('sheet:') ? send(false) : undefined); }
  };
}

export function useWebOverlay(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    return createWebOverlayController({
      setOverlay: setWebOverlay,
      sheets: nativePlatform() === 'ios',
      onNativeClosed: handler => {
        let off: (() => void) | null = null;
        let cancelled = false;
        void onWebOverlayClosed(handler).then(unlisten => { if (cancelled) unlisten(); else off = unlisten; }).catch(error => console.error('[web-overlay] listen failed', error));
        return () => { cancelled = true; off?.(); };
      },
    });
  }, [enabled]);
}
