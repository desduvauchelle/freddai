import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { Message } from '../desktop/types';
import type { CompanionClient, CompanionThread } from './companion';
import { navflash } from './navflash'; // navflash: temporary diagnostics
import { shouldFillViewport } from './transcript-continuity';

export function mergeHistory(older: Message[], newer: Message[]): Message[] {
  const updates = new Map(newer.map(message => [message.id, message]));
  const seen = new Set(older.map(message => message.id));
  return [...older.map(message => updates.get(message.id) ?? message), ...newer.filter(message => !seen.has(message.id))];
}

/**
 * A page lands in at most two commits: the newer half (the rows next to the viewport, so the reading position stays right) now, the older half one frame later.
 * Rows are memoised, so a commit costs roughly its new rows plus a fixed per-commit cost (React walks the whole provider chain); more, smaller chunks
 * multiplied that fixed cost (A/B on a 4x phone: 521 commits and 47 frames over 50 ms with time-budgeted chunks, 267 and 7 with two), while one commit per
 * page made a 135 ms task. Returns where the first chunk starts, cut from `end` backwards.
 */
export const firstChunkStart = (end: number) => end - Math.ceil(end / 2);

const nextFrame = () => new Promise<void>(resolve => {
  let done = false;
  const finish = () => { if (!done) { done = true; resolve(); } };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => finish());
  setTimeout(finish, 50);
});

export type ThreadHistoryWindow = { id: string; messages: Message[]; before?: string | null };

/**
 * Keep the viewed window across polls and restore it when revealing a covered thread. While the loaded window leaves the screen unfilled it pages older
 * messages in by itself (`shouldFillViewport`); `fill: false` holds that back for a transcript the Mac has not confirmed yet (cache, stale).
 */
export function useThreadHistory(thread: CompanionThread | undefined, client: CompanionClient, viewport: RefObject<HTMLDivElement | null>, restored?: ThreadHistoryWindow, { fill = true }: { fill?: boolean } = {}) {
  const [window, setWindow] = useState<ThreadHistoryWindow>();
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  const current = useRef(thread?.id); current.current = thread?.id;
  const request = useRef(0), busy = useRef(false);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  // Pages loaded to fill the screen for this thread, and a tick that re-checks the screen after each one.
  const fills = useRef(0), [fillTick, setFillTick] = useState(0), [filling, setFilling] = useState(false);
  const returning = restored?.id === thread?.id ? restored : undefined;
  useLayoutEffect(() => {
    request.current++; busy.current = false; inflight.current = null; setLoading(false); setError(''); anchor.current = null;
    fills.current = 0; setFilling(false);
    navflash('history.reset', { thread: thread?.id ?? null, restored: returning ? { id: returning.id, n: returning.messages.length, before: returning.before ?? null } : null }); // navflash
    setWindow(returning);
  }, [thread?.id]);
  useLayoutEffect(() => {
    if (!thread || thread.messagesLoaded === false) return;
    navflash('history.sync', { thread: thread.id, threadMessages: thread.messages.length, before: thread.historyBefore ?? null }); // navflash
    setWindow(previous => {
      if (previous?.id === thread.id && !previous.messages.length && !thread.messages.length && previous.before === thread.historyBefore) return previous;
      // A disjoint fresh window means we missed more than a page while disconnected.
      // Reset to the latest page so we never silently display a gap as contiguous history.
      const overlap = previous?.id === thread.id && thread.messages.some(m => previous.messages.some(p => p.id === m.id));
      return { id: thread.id, messages: overlap ? mergeHistory(previous!.messages, thread.messages) : thread.messages,
        before: overlap ? previous!.before : thread.historyBefore };
    });
  }, [thread?.id, thread?.messages, thread?.historyBefore, thread?.messagesLoaded]);
  useLayoutEffect(() => {
    if (anchor.current && viewport.current) {
      viewport.current.scrollTop = anchor.current.top + viewport.current.scrollHeight - anchor.current.height;
      anchor.current = null;
    }
  }, [window, viewport]);
  const shown = window?.id === thread?.id ? window : returning;
  const latest = useRef({ thread, shown, client }); latest.current = { thread, shown, client };
  const inflight = useRef<Promise<boolean> | null>(null);
  /** Loads one older page. Resolves true when messages were added; a call during a load joins it. Reads the latest state, so repeated calls page back one page at a time. */
  function loadOlder(): Promise<boolean> {
    if (inflight.current) return inflight.current;
    const { thread, shown, client } = latest.current;
    if (!thread || !shown?.before || !client.history) return Promise.resolve(false);
    const id = thread.id, before = shown.before, token = ++request.current;
    busy.current = true; setLoading(true); setError('');
    const run = (async () => {
      try {
        const page = await client.history!(id, before);
        if (current.current !== id || token !== request.current) return false;
        // The page lands in two commits (see firstChunkStart), one frame apart: a whole page in one commit is a 135 ms task on a phone. Each chunk is committed
        // synchronously and re-anchors the viewport; an empty page still moves `before`.
        let end = page.messages.length, added = false, first = true;
        do {
          if (current.current !== id || token !== request.current) return added;
          const start = first ? firstChunkStart(end) : 0, chunk = page.messages.slice(start, end), last = start === 0;
          const el = viewport.current;
          if (el) anchor.current = { height: el.scrollHeight, top: el.scrollTop };
          flushSync(() => setWindow(previous => previous?.id === id && previous.before === before ? { ...previous, messages: mergeHistory(chunk, previous.messages), before: last ? page.before : previous.before } : previous));
          added = true; end = start;
          if (first) { first = false; if (token === request.current) setLoading(false); } // rows are on screen: drop the loader, the rest keeps landing
          if (!last) await nextFrame();
        } while (end > 0);
        return true;
      } catch (reason) {
        if (current.current === id && token === request.current) setError(reason instanceof Error ? reason.message : String(reason));
        return false;
      } finally {
        // A load of a thread left meanwhile must not release the current thread's: its next request would overlap.
        if (token === request.current) { busy.current = false; setLoading(false); inflight.current = null; }
      }
    })();
    inflight.current = run;
    return run;
  }
  // No "Load older" over a thread the Mac sent unloaded or over an empty list: there is nothing to page back from.
  const hasOlder = !!shown?.before && !!client.history && thread?.messagesLoaded !== false && (shown?.messages.length ?? 0) > 0;
  // After every commit that changed the window: when what is drawn leaves the screen unfilled, page back until it fills, history ends, a page fails or
  // the budget is spent. A page lands in two commits, so the re-check waits for the whole load (the tick) instead of the first chunk.
  useEffect(() => {
    const el = viewport.current, id = thread?.id;
    // The layout is only read when a page could be asked for at all.
    const wanted = fill && !!el && hasOlder && !loading && !error && el.clientHeight > 0
      && shouldFillViewport({ hasOlder, loading, error: !!error, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, pages: fills.current });
    if (!wanted) { if (!loading && !inflight.current) setFilling(false); return; }
    if (!inflight.current) {
      fills.current++;
      console.info('[companion-history]', JSON.stringify({ event: 'fill_page', thread: id, page: fills.current, held: shown?.messages.length ?? 0, scrollHeight: el!.scrollHeight, clientHeight: el!.clientHeight }));
    }
    setFilling(true);
    void loadOlder().then(() => { if (current.current === id) setFillTick(tick => tick + 1); });
  }, [shown, hasOlder, loading, error, fill, fillTick]);
  return { window: shown, messages: shown?.messages ?? thread?.messages ?? [], hasOlder, loading: loading || (filling && hasOlder && !error), error, loadOlder };
}
