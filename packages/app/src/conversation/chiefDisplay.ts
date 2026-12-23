import { useSyncExternalStore } from 'react';

/**
 * "Show routine Master Chief updates" (Thread display settings). Off by default: the Master Chief chat then shows a card only for a final
 * completion, a decision or a blocker (see chiefVisibility). On = nothing is hidden or coalesced.
 * The Mac keeps it in this device's localStorage and publishes it with the other thread-list settings (`thread_list.showRoutineChiefUpdates`);
 * the phone applies the value its paired Mac publishes (`applyPublishedShowRoutine`) and does not store it.
 */
export const SHOW_ROUTINE_KEY = 'freddai.showRoutineChiefUpdates';

const listeners = new Set<() => void>();
const read = () => { try { return JSON.parse(localStorage.getItem(SHOW_ROUTINE_KEY) || 'false') === true; } catch { return false; } };
let value = read();
const emit = () => listeners.forEach(fn => fn());

export const getShowRoutineChief = () => value;

/** Sets the switch (Mac). Persists on this device. */
export function setShowRoutineChief(next: boolean): void {
  if (value === next) return;
  value = next;
  try { localStorage.setItem(SHOW_ROUTINE_KEY, JSON.stringify(next)); } catch (error) { console.warn('chief.display_pref_save_failed', String(error)); }
  emit();
}

/** Phone: follow the paired Mac's published setting; an absent value (older Mac) leaves the default. */
export function applyPublishedShowRoutine(published: boolean | undefined): void {
  if (typeof published !== 'boolean' || value === published) return;
  value = published;
  emit();
}

export function useShowRoutineChief(): boolean {
  return useSyncExternalStore(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; }, getShowRoutineChief, () => false);
}
