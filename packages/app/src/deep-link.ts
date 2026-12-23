import { useEffect, useRef } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/**
 * OS-level `freddai://thread/<uuid>` and `freddai://board/<id>` links. The native layer (`apps/native/src-tauri/src/deep_link.rs`) is the only
 * parser: it validates the untrusted URL, queues the result and pings this window with `deep-link`.
 * The UI only ever sees a validated thread id or a rejection code, never the URL text.
 */
export type DeepLinkDelivery = { kind: 'thread'; id: string } | { kind: 'board'; id: string } | { kind: 'rejected'; reason: string };

export const DEEP_LINK_EVENT = 'deep-link';
export const THREAD_NOT_FOUND = 'That thread was not found';
export const BOARD_NOT_FOUND = 'That board is no longer available';
export const LINK_NOT_VALID = 'That Freddai link is not valid';

type Handlers = {
  /** Called once per validated thread link, only after `ready`. The host decides whether the thread exists (use `THREAD_NOT_FOUND`). */
  onThread: (id: string) => void;
  /** Called once per validated board link (`freddai://board/<id>`), only after `ready`. The host decides whether the board exists (use `BOARD_NOT_FOUND`). Without it a board link is refused loudly. */
  onBoard?: (id: string) => void;
  /** Called once per link the native layer rejected (already logged there). Must tell the user. */
  onRejected: (reason: string) => void;
};

/**
 * Receives links opened from outside the app and applies them through `onThread`.
 * - Cold start: the native queue already holds the link; draining after the listener is registered picks it up.
 * - Warm start: the `deep-link` event wakes a drain.
 * - Queue-until-ready: drained links wait in memory until `ready` (data loaded) is true, then are applied in order.
 * `enabled` is false for windows that must not navigate (thread pop-outs) and outside Tauri.
 */
export function useDeepLinks({ enabled, ready, onThread, onBoard, onRejected }: { enabled: boolean; ready: boolean } & Handlers) {
  const pending = useRef<DeepLinkDelivery[]>([]);
  const handlers = useRef<Handlers>({ onThread, onBoard, onRejected });
  handlers.current = { onThread, onBoard, onRejected };
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const flush = useRef(() => {});
  flush.current = () => {
    if (!readyRef.current) return;
    for (const item of pending.current.splice(0)) {
      if (item.kind === 'thread') handlers.current.onThread(item.id);
      else if (item.kind === 'board') {
        if (handlers.current.onBoard) handlers.current.onBoard(item.id);
        else {
          console.warn(JSON.stringify({ event: 'deep_link.board_unhandled', id: item.id }));
          handlers.current.onRejected('board_unsupported');
        }
      }
      else handlers.current.onRejected(item.reason);
    }
  };
  useEffect(() => {
    if (!enabled || !isTauri()) return;
    let live = true;
    let stop: (() => void) | undefined;
    const drain = async () => {
      try {
        const items = await invoke<DeepLinkDelivery[]>('deep_link_take');
        // The native command always returns a list; a bridge without it (test doubles) yields nothing to apply.
        if (Array.isArray(items)) pending.current.push(...items);
        console.info(JSON.stringify({ event: 'deep_link.drained', count: Array.isArray(items) ? items.length : -1, ready: readyRef.current }));
        flush.current();
      } catch (error) {
        console.error(JSON.stringify({ event: 'deep_link.take_failed', error: String(error) }));
        handlers.current.onRejected('take_failed');
      }
    };
    // Register first, drain second: a link arriving between the two is caught by the drain.
    listen(DEEP_LINK_EVENT, () => { void drain(); }).then(off => { if (live) stop = off; else off(); }, error => {
      console.error(JSON.stringify({ event: 'deep_link.listen_failed', error: String(error) }));
      handlers.current.onRejected('listen_failed');
    }).then(() => { if (live) return drain(); });
    return () => { live = false; stop?.(); };
  }, [enabled]);
  useEffect(() => { if (ready) flush.current(); }, [ready]);
}
