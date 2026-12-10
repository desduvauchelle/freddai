import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Newspaper } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import { feedDomain, feedHue, feedInitials, feedRelativeTime, groupFeed, mergeFeed, type FeedEntry } from '../../../desktop/scout/feed/feed-model';
import { listFeed } from '../scout-client';
import { errorMessage, type ScoutTabProps } from '../types';
import { ItemSheet } from '../components/ItemSheet';
import { dateTimeLabel } from '../components/scout-format';
import { InboxChip } from '../components/InboxChip';
import { FilteredEmpty, useInboxScope } from '../components/InboxScope';
import { inboxMatchesAccount, inboxNameOfSource } from '../inbox-filter';

/** Entries per page, same as the desktop Feed. */
export const FEED_PAGE_SIZE = 20;

/** Feed: auto-archived mail as summaries, newest first, paged back with the `before` cursor. Tap a post to read the mail (read-only). */
export function FeedTab({ client }: ScoutTabProps) {
  const scope = useInboxScope();
  const [entries, setEntries] = useState<FeedEntry[]>([]);
  const [nextBefore, setNextBefore] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [moreError, setMoreError] = useState<string | undefined>();
  const [open, setOpen] = useState<FeedEntry | undefined>();
  const alive = useRef(true);
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // One inbox selected: the Mac returns only that mailbox's posts (before paging), so "Load more" pages the filtered list. A post of another mailbox never reaches the phone then.
  const account = scope.filter === 'all' ? undefined : scope.sources.find(s => s.id === scope.filter)?.account;
  const loadedFor = useRef<string | undefined>(account);
  const refresh = useCallback(async () => {
    setLoading(true); setError(undefined);
    try {
      const page = await listFeed(client, { limit: FEED_PAGE_SIZE, ...(account ? { account } : {}) });
      if (!alive.current) return;
      const sameScope = loadedFor.current === account; loadedFor.current = account;
      setEntries(cur => mergeFeed(sameScope ? cur : [], page.entries)); setNextBefore(page.nextBefore);
    } catch (e) { if (alive.current) setError(errorMessage(e)); }
    finally { if (alive.current) setLoading(false); }
  }, [client, account]);
  useEffect(() => { void refresh(); }, [refresh]);

  const loadMore = useCallback(async () => {
    if (!nextBefore || loadingMore) return;
    setLoadingMore(true); setMoreError(undefined);
    try {
      const page = await listFeed(client, { limit: FEED_PAGE_SIZE, before: nextBefore, ...(account ? { account } : {}) });
      if (!alive.current) return;
      setEntries(cur => mergeFeed(cur, page.entries)); setNextBefore(page.nextBefore);
    } catch (e) { if (alive.current) setMoreError(errorMessage(e)); }
    finally { if (alive.current) setLoadingMore(false); }
  }, [client, nextBefore, loadingMore, account]);

  // Scrolling near the end loads the next page; the "Load more" button does the same.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !nextBefore || moreError || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(hits => { if (hits.some(h => h.isIntersecting)) void loadMore(); }, { rootMargin: '300px' });
    io.observe(el);
    return () => io.disconnect();
  }, [nextBefore, moreError, loadMore]);

  const now = Date.now();
  // A feed post knows its mailbox address (`account`), not a source id: the inbox is the source with that address. A post whose mailbox is no inbox shows only under "All inboxes".
  const shown = useMemo(() => entries.filter(e => inboxMatchesAccount(scope.filter, scope.sources, e.account)), [entries, scope.filter, scope.sources]);
  const groups = useMemo(() => groupFeed(shown, Date.now()), [shown]);
  const sourceOf = (account: string) => scope.sources.find(s => s.account.trim().toLowerCase() === account.trim().toLowerCase())?.id;
  const filtered = scope.filter !== 'all';
  const empty = !loading && !error && entries.length === 0 && !filtered;
  const filteredEmpty = !loading && !error && shown.length === 0 && filtered;

  return <div className="scout-tab scout-feed" data-testid="feed">
    {error && <div role="alert" className="scout-banner scout-error" data-testid="feed-load-error"><span>Could not load the feed: {error}</span><Button size="sm" variant="outline" onClick={() => void refresh()}>Retry</Button></div>}
    {loading && entries.length === 0 && !error && <p role="status" className="companion-scout-status">Loading feed…</p>}
    {empty && <div className="scout-clear" data-testid="feed-empty">
      <span className="scout-check-circle"><Newspaper aria-hidden /></span>
      <h2>Nothing in your Feed yet</h2>
      <p className="scout-muted">Add a Feed step to a bucket to see emails here.</p>
    </div>}
    {filteredEmpty && <FilteredEmpty scope={scope} text={`No Feed posts from ${scope.name ?? 'this inbox'}${nextBefore ? ' in what is loaded yet' : ''}.`} />}
    {groups.map(g => <section key={g.label} className="scout-group" aria-label={g.label}>
      <header className="scout-group-head"><h2>{g.label}</h2></header>
      <ul className="scout-list">{g.entries.map(e => {
        const from = e.fromName.trim() || e.fromEmail;
        return <li key={e.id} className="scout-row" data-testid={`feed-post-${e.id}`}>
          <button type="button" className="scout-row-main scout-feed-post" aria-label={`Open email from ${from}: ${e.subject}`} onClick={() => setOpen(e)}>
            <span className="scout-avatar" aria-hidden style={{ background: `hsl(${feedHue(e.fromEmail)} 55% 45%)` }}>{feedInitials(e.fromName, e.fromEmail)}</span>
            <span className="scout-feed-main">
              <span className="scout-row-head"><b className="scout-trunc">{from}</b><span className="scout-muted">{feedDomain(e.fromEmail)} · {feedRelativeTime(e.receivedAt, now)}</span></span>
              <span className="scout-subject scout-trunc">{e.subject || '(no subject)'}</span>
              {e.summary && <span className="scout-summary">{e.summary}</span>}
              {!filtered && scope.options.length > 1 && (() => { const name = inboxNameOfSource(scope.sources, sourceOf(e.account)); return name ? <InboxChip name={name} /> : null; })()}
              {e.highlights.length > 0 && <span className="scout-highlights">{e.highlights.map((h, i) => <span key={i} className="scout-chip">{h}</span>)}</span>}
              {e.error && <span className="scout-error" role="alert"><AlertTriangle aria-hidden size={12} /> Summary failed: {e.error}</span>}
            </span>
          </button>
        </li>;
      })}</ul>
    </section>)}
    {moreError && <div role="alert" className="scout-banner scout-error" data-testid="feed-more-error"><span>Could not load older emails: {moreError}</span><Button size="sm" variant="outline" onClick={() => void loadMore()}>Retry</Button></div>}
    {nextBefore && !moreError && <div ref={sentinel} className="scout-more"><Button variant="outline" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading older emails…' : 'Load more'}</Button></div>}
    {open && <ItemSheet client={client} title={open.subject || '(no subject)'} subtitle={`${open.fromName.trim() || open.fromEmail} · ${dateTimeLabel(Date.parse(open.receivedAt))} · ${open.bucketName}`}
      mail={{ account: open.account, threadId: open.threadId, messageId: open.messageId }} onClose={() => setOpen(undefined)} />}
  </div>;
}
