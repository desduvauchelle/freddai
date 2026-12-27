import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { Message } from './types';
import { mergeHistory } from '../mobile/use-thread-history';

type Page = { messages: Message[]; before: string | null };
export type OlderMessages = {
  /** Older pages followed by the thread's newest window. */
  messages: Message[];
  hasOlder: boolean;
  loading: boolean;
  error: string;
  /** Loads one older page. Resolves true when messages were added; a call during a load joins it. */
  loadOlder: () => Promise<boolean>;
};

/** An open desktop thread carries only its newest messages (`historyBefore` is the cursor). This pages older ones
 * in as the user scrolls to the top, keeps them across snapshot updates, and holds the scroll position steady. */
export function useOlderMessages(
  thread: { id: string; messages: Message[]; historyBefore?: string | null },
  fetchPage: (thread: string, before: string) => Promise<Page>,
  viewport: RefObject<HTMLElement | null>,
): OlderMessages {
  const [older, setOlder] = useState<{ id: string; messages: Message[]; before: string | null | undefined }>({ id: thread.id, messages: [], before: undefined });
  const [loading, setLoading] = useState(false), [error, setError] = useState('');
  // Keep rows evicted from the live window. Otherwise a burst of hidden tools
  // splices unrelated old pages directly onto the newest forty rows.
  const committed = useRef(thread);
  useLayoutEffect(() => {
    const prior = committed.current;
    committed.current = thread;
    if (prior.id !== thread.id || prior.messages === thread.messages) return;
    const first = thread.messages[0]?.id;
    const offset = prior.messages.findIndex(m => m.id === first);
    if (offset === 0 && thread.historyBefore) return;
    setOlder(previous => {
      // A full replacement or a missed window must page from the new cursor.
      if (!thread.historyBefore || offset < 0) {
        return previous.before === undefined && !previous.messages.length ? previous
          : { id: thread.id, messages: [], before: undefined };
      }
      const prefix = previous.id === thread.id ? previous.messages : [];
      return { id: thread.id, messages: mergeHistory(prefix, prior.messages.slice(0, offset)),
        before: previous.before === undefined ? prior.historyBefore ?? null : previous.before };
    });
  }, [thread]);
  const own = older.id === thread.id ? older : { id: thread.id, messages: [] as Message[], before: undefined };
  // Until an older page is loaded the cursor is the host's; afterwards it is the last page's.
  const before = own.before === undefined ? thread.historyBefore ?? null : own.before;
  const latest = useRef({ id: thread.id, before, fetchPage });
  latest.current = { id: thread.id, before, fetchPage };
  const inflight = useRef<Promise<boolean> | null>(null), request = useRef(0);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  useEffect(() => { request.current++; inflight.current = null; setLoading(false); setError(''); setOlder({ id: thread.id, messages: [], before: undefined }); }, [thread.id]);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (anchor.current && el) { el.scrollTop = anchor.current.top + el.scrollHeight - anchor.current.height; anchor.current = null; }
  }, [older, viewport]);
  const loadOlder = useCallback((): Promise<boolean> => {
    if (inflight.current) return inflight.current;
    const { id, before, fetchPage } = latest.current;
    if (!before) return Promise.resolve(false);
    const token = ++request.current;
    setLoading(true); setError('');
    const run = (async () => {
      try {
        const page = await fetchPage(id, before);
        if (latest.current.id !== id || latest.current.before !== before) return false;
        const el = viewport.current;
        if (el) anchor.current = { height: el.scrollHeight, top: el.scrollTop };
        // Committed at once, so the cursor has moved before the next request can read it.
        flushSync(() => setOlder(previous => {
          const base = previous.id === id ? previous : { id, messages: [] as Message[], before: undefined };
          return { id, messages: mergeHistory(page.messages, base.messages), before: page.before ?? null };
        }));
        return page.messages.length > 0;
      } catch (reason) {
        // A failed page is shown, never mistaken for the start of the conversation.
        console.error(JSON.stringify({ event: 'desktop.history_page_failed', thread: id, before, error: String(reason) }));
        if (latest.current.id === id) setError(reason instanceof Error ? reason.message : String(reason));
        return false;
      } finally {
        // A load of a thread left meanwhile must not release the current thread's.
        if (token === request.current) { inflight.current = null; setLoading(false); }
      }
    })();
    inflight.current = run;
    return run;
  }, [viewport]);
  return { messages: own.messages.length ? mergeHistory(own.messages, thread.messages) : thread.messages, hasOlder: !!before, loading, error, loadOlder };
}
