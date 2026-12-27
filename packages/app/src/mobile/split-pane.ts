import { useEffect, useState } from 'react';

/**
 * Split view on a wide iPhone screen (the unfolded display of a folding iPhone): the conversation on the left, the workspace pane on the right.
 * The native shell owns the decision (option on, screen wide enough, a conversation showing; `SplitLayout` in CompanionLayout.swift) and gives the
 * pane to the page as extra trailing safe area, so `.companion` (padded by env(safe-area-inset-right)) already ends at the divider. It publishes the
 * state as `window.__freddaiSplit`, a `freddai:split` event and the `--split-pane-width` variable; this module is the page's read side.
 * Everywhere else (other iPhones, iPad, Mac, browser) the state is never set and nothing here does anything.
 */
export type SplitState = { available: boolean; enabled: boolean; active: boolean; paneWidth: number; chatWidth: number };
export const NO_SPLIT: SplitState = { available: false, enabled: false, active: false, paneWidth: 0, chatWidth: 0 };
export const SPLIT_EVENT = 'freddai:split';

/** What the pane shows on top of its home view. */
export type PaneItem = { kind: 'thread'; id: string } | { kind: 'board'; id: string };

/** Never trusts the shape: anything that is not a complete, sane state reads as "no split". */
export function parseSplitState(value: unknown): SplitState {
  if (!value || typeof value !== 'object') return NO_SPLIT;
  const v = value as Record<string, unknown>;
  const paneWidth = typeof v.paneWidth === 'number' && Number.isFinite(v.paneWidth) ? Math.max(0, v.paneWidth) : 0;
  const chatWidth = typeof v.chatWidth === 'number' && Number.isFinite(v.chatWidth) ? Math.max(0, v.chatWidth) : 0;
  const active = v.active === true && paneWidth > 0;
  return { available: v.available === true, enabled: v.enabled === true, active, paneWidth: active ? paneWidth : 0, chatWidth: active ? chatWidth : 0 };
}

export function readSplitState(): SplitState {
  return typeof window === 'undefined' ? NO_SPLIT : parseSplitState((window as { __freddaiSplit?: unknown }).__freddaiSplit);
}

type SplitAction = 'hide' | 'show' | 'sync' | 'office-on' | 'office-off';
/** Tells the native shell to turn the option off / on, or to publish its state again. False when there is no native shell to tell. */
export function postSplit(action: SplitAction): boolean {
  const handler = typeof window === 'undefined' ? undefined
    : (window as { webkit?: { messageHandlers?: { freddaiSplit?: { postMessage: (body: unknown) => void } } } }).webkit?.messageHandlers?.freddaiSplit;
  if (!handler) return false;
  try { handler.postMessage({ action }); return true; } catch (error) { console.error('[split] native message failed', error); return false; }
}

const same = (a: SplitState, b: SplitState) => a.available === b.available && a.enabled === b.enabled && a.active === b.active && a.paneWidth === b.paneWidth && a.chatWidth === b.chatWidth;

export function useSplitState(): SplitState {
  const [state, setState] = useState(readSplitState);
  useEffect(() => {
    const update = (event?: Event) => {
      const next = parseSplitState(event instanceof CustomEvent && event.detail ? event.detail : (window as { __freddaiSplit?: unknown }).__freddaiSplit);
      setState(old => same(old, next) ? old : next);
    };
    window.addEventListener(SPLIT_EVENT, update);
    update();
    // The shell may have published before this page (re)mounted.
    postSplit('sync');
    return () => window.removeEventListener(SPLIT_EVENT, update);
  }, []);
  return state;
}

/**
 * Where a thread or board tapped in the conversation opens. With the pane showing it opens there, beside the chat; otherwise the caller keeps its
 * normal navigation (a sheet over the chat). The conversation's own thread never opens beside itself.
 */
export function opensInPane(split: SplitState, item: PaneItem, current: string | undefined): boolean {
  if (!split.active) return false;
  return !(item.kind === 'thread' && item.id === current);
}

/** The pane's item for the conversation now on screen: dropped when that conversation is the item itself or the item's thread no longer exists. */
export function paneItemFor(item: PaneItem | null, current: string | undefined, threadExists: (id: string) => boolean): PaneItem | null {
  if (!item) return null;
  if (item.kind === 'thread' && (item.id === current || !threadExists(item.id))) return null;
  return item;
}

const sameItem = (a: PaneItem, b: PaneItem) => a.kind === b.kind && a.id === b.id;
/** Opening an item puts it on top of what the pane shows; one already underneath comes back to the top instead of stacking twice. */
export function pushPane(stack: PaneItem[], item: PaneItem): PaneItem[] {
  return [...stack.filter(x => !sameItem(x, item)), item];
}
/** The pane's stack for the conversation now on screen (see `paneItemFor`); its last entry is what shows, closing it shows the one before. */
export function paneStackFor(stack: PaneItem[], current: string | undefined, threadExists: (id: string) => boolean): PaneItem[] {
  return stack.filter(item => paneItemFor(item, current, threadExists));
}

/** True while the native shell's icon rail carries the home controls (folding iPhone); the shell sets the attribute. */
export function chromeRailShowing(): boolean {
  return typeof document !== 'undefined' && document.documentElement.hasAttribute('data-chrome-rail');
}
/**
 * A tap on the rail's Master Chief button while Master Chief is already the home conversation: with the rail there is no header avatar, so the tap
 * opens (or closes) Master Chief's sections (Board, Activity, Threads, Notes, Settings). In split view too: the right pane is the Office page, so
 * the sections sheet is where they live. Not without the rail (the avatar is there).
 */
export function railRetapTogglesSections(state: { rail: boolean; homeChief: boolean }): boolean {
  return state.rail && state.homeChief;
}
