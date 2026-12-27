import { useCallback, useSyncExternalStore } from 'react';
import { getOpenModals, subscribeOpenModals, type ModalInfo } from '@freddai/ui/lib/modal-registry';

/**
 * How an open companion sheet is shown:
 * - `host`: inside a real iOS sheet (UIKit draws the sheet and owns the swipe down);
 * - `nested`: a web sheet on top of one of those; the same swipe closes it, so it has no X either;
 * - `web`: a plain web bottom sheet, which needs its close button.
 */
export type SheetRole = 'host' | 'nested' | 'web';

let active = false;
let fallback: ReadonlySet<string> = new Set(); // sheets native could not host (or let go of): they stay up as plain web sheets
const listeners = new Set<() => void>();
const publish = () => { for (const listener of [...listeners]) listener(); };

/** On while the iOS shell is there to host sheets. */
export function setNativeSheetsActive(value: boolean): void { active = value; fallback = new Set(); publish(); }
export function fallBackToWebSheet(id: string): void { fallback = new Set([...fallback, id]); publish(); }
/** Forgets sheets that are gone, so the next time they open they are hosted again. */
export function pruneFallback(): void {
  const open = new Set(getOpenModals().map(modal => modal.id));
  if ([...fallback].some(id => !open.has(id))) { fallback = new Set([...fallback].filter(id => open.has(id))); publish(); }
}

const hostable = (modal: ModalInfo) => active && !!modal.hostable && !fallback.has(modal.id);
/** Hosted sheets leave with their native sheet, so one that is closing no longer counts. Everything else counts until it is unmounted. */
export const liveModals = () => getOpenModals().filter(modal => !(modal.closing && hostable(modal)));

export type OverlayTarget = { key: 'closed' | 'cover' } | { key: `sheet:${string}`; id: string; locked: boolean };
/** What the native side should be showing for the modals that are open now. The oldest one decides. */
export function overlayTarget(): OverlayTarget {
  const live = liveModals();
  const base = live[0];
  if (!base) return { key: 'closed' };
  if (!hostable(base)) return { key: 'cover' };
  return { key: `sheet:${base.id}`, id: base.id, locked: live.length > 1 || !!base.locked };
}

export function sheetRole(id: string): SheetRole {
  if (!active || fallback.has(id)) return 'web';
  const all = getOpenModals();
  const index = all.findIndex(modal => modal.id === id);
  const base = (index < 0 ? all : all.slice(0, index)).find(modal => !(modal.closing && hostable(modal)));
  return !base ? 'host' : hostable(base) ? 'nested' : 'web';
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const off = subscribeOpenModals(listener);
  return () => { listeners.delete(listener); off(); };
};
export function useSheetRole(id: string): SheetRole {
  return useSyncExternalStore(subscribe, useCallback(() => sheetRole(id), [id]), () => 'web');
}
