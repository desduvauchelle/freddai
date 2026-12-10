import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Newspaper } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { FEED_PAGE_SIZE, type FeedApi } from "./feed-api";
import { feedBuckets, feedDomain, feedHue, feedInitials, feedRelativeTime, filterFeed, groupFeed, mergeFeed, type FeedEntry } from "./feed-model";
import { InboxChip, InboxEmpty, useInboxScope } from "../InboxFilter";
import { inboxMatchesAccount } from "../inbox-filter";
import "../overview/overview.css";
import "./feed.css";

const POLL_MS = 60_000;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface FeedViewProps {
  api: FeedApi;
  now: number;
  /** Open the email behind a post. */
  onOpenEntry: (entry: FeedEntry) => void;
  /** Empty state: go to the Rules view to add a Feed step. */
  onOpenRules: () => void;
  /** Sample data: show these and never call the host. */
  sampleEntries?: FeedEntry[];
}

export function FeedPost({ entry, now, onOpen }: { entry: FeedEntry; now: number; onOpen: (e: FeedEntry) => void }) {
  const from = entry.fromName.trim() || entry.fromEmail;
  return (
    <li className="fd-li">
      <button type="button" className="fd-post" data-testid={`feed-post-${entry.id}`} data-failed={entry.error ? "true" : undefined} aria-label={`Open email from ${from}: ${entry.subject}`} onClick={() => onOpen(entry)}>
        <span className="fd-avatar" aria-hidden="true" style={{ background: `hsl(${feedHue(entry.fromEmail)} 55% 45%)` }}>{feedInitials(entry.fromName, entry.fromEmail)}</span>
        <span className="fd-main">
          <span className="fd-head">
            <b className="fd-name">{from}</b>
            <span className="sov-muted fd-meta">{feedDomain(entry.fromEmail)} · <time dateTime={entry.receivedAt}>{feedRelativeTime(entry.receivedAt, now)}</time></span>
            <span className="fd-chip">{entry.bucketName}</span>
            <InboxChip account={entry.account} />
          </span>
          <span className="fd-subject">{entry.subject || "(no subject)"}</span>
          {entry.summary && <span className="fd-summary">{entry.summary}</span>}
          {entry.highlights.length > 0 && <span className="fd-highlights">{entry.highlights.map((h, i) => <span key={i} className="fd-hl">{h}</span>)}</span>}
          {entry.error && <span className="fd-warn" role="alert"><AlertTriangle size={12} aria-hidden="true" />Summary failed: {entry.error}</span>}
        </span>
      </button>
    </li>
  );
}

function Skeletons() {
  return (
    <ul className="fd-list" aria-busy="true" aria-label="Loading feed" data-testid="feed-loading">
      {[0, 1, 2].map(i => (
        <li key={i} className="fd-li"><div className="fd-post fd-skel"><span className="fd-avatar fd-skel-bar" /><span className="fd-main"><span className="fd-skel-bar fd-skel-w40" /><span className="fd-skel-bar fd-skel-w70" /><span className="fd-skel-bar" /></span></div></li>
      ))}
    </ul>
  );
}

/** Auto-archived mail as a social-style timeline of summaries. Load failures show on the page with Retry; they never turn into an empty feed. */
export function FeedView({ api, now, onOpenEntry, onOpenRules, sampleEntries }: FeedViewProps) {
  const [entries, setEntries] = useState<FeedEntry[]>(sampleEntries ?? []);
  const [nextBefore, setNextBefore] = useState<string | undefined>();
  const [loading, setLoading] = useState(!sampleEntries);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [moreError, setMoreError] = useState<string | undefined>();
  const [bucketId, setBucketId] = useState<string | undefined>();
  const sentinel = useRef<HTMLDivElement>(null);
  const { selected, sources, options } = useInboxScope();
  /** The mail address of the picked inbox: the host filters by it before paging, so "load more" keeps working in a filtered view. */
  const account = selected === "all" ? undefined : sources.find(s => s.id === selected)?.account;
  /** Which account the list on screen and its `nextBefore` cursor belong to ("" = all). A change restarts paging from the newest post. */
  const loadedFor = useRef<string | null>(null);
  const accountNow = useRef(account);
  accountNow.current = account;

  /** First page: initial load, retry, poll and focus refresh. Keeps what is on screen if it fails. */
  const refresh = useCallback(async () => {
    if (sampleEntries) { setEntries(sampleEntries); setLoading(false); return; }
    const asked = account;
    try {
      const page = await api.list({ limit: FEED_PAGE_SIZE, ...(asked ? { account: asked } : {}) });
      if (accountNow.current !== asked) return; // the inbox changed while this was in flight
      setEntries(cur => mergeFeed(cur, page.entries));
      if (loadedFor.current !== (asked ?? "")) { setNextBefore(page.nextBefore); loadedFor.current = asked ?? ""; }
      setError(undefined);
    } catch (e) {
      console.error("scout-feed.list_failed", { message: msg(e) });
      setError(msg(e));
    } finally { setLoading(false); }
  }, [api, sampleEntries, account]);

  // A cursor belongs to one inbox's list: drop it when the inbox changes, before the new first page sets its own.
  useEffect(() => { loadedFor.current = null; setNextBefore(undefined); setMoreError(undefined); }, [account]);
  useEffect(() => {
    void refresh();
    if (sampleEntries) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    const onFocus = () => { if (document.visibilityState !== "hidden") void refresh(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => { clearInterval(timer); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
  }, [refresh, sampleEntries]);

  const loadMore = useCallback(async () => {
    if (!nextBefore || loadingMore || sampleEntries) return;
    setLoadingMore(true); setMoreError(undefined);
    const asked = account;
    try {
      const page = await api.list({ limit: FEED_PAGE_SIZE, before: nextBefore, ...(asked ? { account: asked } : {}) });
      if (accountNow.current !== asked) return;
      setEntries(cur => mergeFeed(cur, page.entries));
      setNextBefore(page.nextBefore);
    } catch (e) {
      console.error("scout-feed.load_more_failed", { message: msg(e) });
      setMoreError(msg(e));
    } finally { setLoadingMore(false); }
  }, [api, nextBefore, loadingMore, sampleEntries, account]);

  useEffect(() => {
    const el = sentinel.current;
    if (!el || !nextBefore || moreError || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(hits => { if (hits.some(h => h.isIntersecting)) void loadMore(); }, { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [nextBefore, moreError, loadMore]);

  /** Only the picked inbox's posts. The host already filtered what it sent; this also drops posts fetched earlier for another inbox. */
  const inbox = useMemo(() => entries.filter(e => inboxMatchesAccount(selected, sources, e.account)), [entries, selected, sources]);
  const buckets = useMemo(() => feedBuckets(inbox), [inbox]);
  const activeBucket = bucketId && buckets.some(b => b.id === bucketId) ? bucketId : undefined;
  const groups = useMemo(() => groupFeed(filterFeed(inbox, activeBucket), now), [inbox, activeBucket, now]);
  const empty = !loading && !error && inbox.length === 0;
  const picked = options.some(o => o.id === selected);

  return (
    <div className="sov fd" data-testid="feed-view">
      <div className="fd-col">
        <header className="fd-top"><h3>Feed</h3><p className="sov-muted">Emails that skip your inbox, summarised. Click one to read it.</p></header>
        {error && <div className="fd-load-err" role="alert" data-testid="feed-load-error"><span>Could not load the feed: {error}</span><Button size="sm" variant="outline" onClick={() => { setLoading(inbox.length === 0); void refresh(); }}>Retry</Button></div>}
        {buckets.length > 1 && (
          <div className="fd-filters" role="group" aria-label="Filter by bucket">
            <button type="button" className="fd-filter" aria-pressed={!activeBucket} onClick={() => setBucketId(undefined)}>All</button>
            {buckets.map(b => <button key={b.id} type="button" className="fd-filter" aria-pressed={activeBucket === b.id} onClick={() => setBucketId(b.id)}>{b.name}</button>)}
          </div>
        )}
        {loading && inbox.length === 0 && <Skeletons />}
        {empty && picked && <div className="fd-empty" data-testid="feed-inbox-empty-wrap"><Newspaper size={22} aria-hidden="true" /><InboxEmpty what="feed entries" testId="feed-inbox-empty" /></div>}
        {empty && !picked && (
          <div className="fd-empty" data-testid="feed-empty">
            <Newspaper size={22} aria-hidden="true" />
            <p><b>Nothing in your Feed yet</b></p>
            <p className="sov-muted">Add a Feed step to a bucket to see emails here.</p>
            <Button size="sm" variant="outline" onClick={onOpenRules}>Open Buckets</Button>
          </div>
        )}
        {groups.map(g => (
          <section key={g.label} className="fd-group" aria-label={g.label}>
            <h4 className="fd-day sov-eyebrow">{g.label}</h4>
            <ul className="fd-list">{g.entries.map(e => <FeedPost key={e.id} entry={e} now={now} onOpen={onOpenEntry} />)}</ul>
          </section>
        ))}
        {moreError && <div className="fd-load-err" role="alert" data-testid="feed-more-error"><span>Could not load older emails: {moreError}</span><Button size="sm" variant="outline" onClick={() => void loadMore()}>Retry</Button></div>}
        {nextBefore && !moreError && <div ref={sentinel} className="fd-sentinel sov-muted" data-testid="feed-sentinel">{loadingMore ? "Loading older emails…" : ""}</div>}
      </div>
    </div>
  );
}
