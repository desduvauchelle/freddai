import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCheck, ExternalLink, Newspaper } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { FEED_PAGE_SIZE, type FeedApi } from "./feed-api";
import { FEED_ORDER_LABEL, feedBuckets, feedChips, feedDate, feedHeadline, feedMoney, feedOrderFromSubject, feedRelativeTime, feedSummary, feedUnreadCount, filterFeed, groupFeed, markEntriesRead, mergeFeed, type FeedEntry } from "./feed-model";
import { BrandIcon } from "../brand/BrandIcon";
import { InboxChip, InboxEmpty, useInboxScope } from "../InboxFilter";
import { inboxMatchesAccount } from "../inbox-filter";
import "../overview/overview.css";
import "../brand/brand-icon.css";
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
  /** Called with the unread count of the inbox on screen (all buckets), so a tab label can show it. */
  onUnreadChange?: (n: number) => void;
}

const STATUS_TONE: Record<string, string> = { delivered: "ok", out_for_delivery: "go", shipped: "go", cancelled: "bad", returned: "bad" };

/** Order / shipment facts as a compact block: what was bought, the price, the status and the arrival date. Nothing is invented: an unknown price or total is simply not shown. */
export function FeedOrderBlock({ entry }: { entry: FeedEntry }) {
  const o = entry.order;
  const fromSubject = feedOrderFromSubject(entry.subject);
  if (!o && !fromSubject) return null;
  const status = o && o.status !== "other" ? o.status : fromSubject?.status ?? "other";
  const items = o?.items ?? [];
  const total = feedMoney(o?.total, o?.currency);
  const arrival = feedDate(o?.arrival);
  const verb = status === "delivered" ? "Delivered" : "Arrives";
  return (
    <span className="fd-order" data-testid="feed-order">
      {items.length > 0 ? items.map((it, i) => {
        const price = feedMoney(it.price, o?.currency);
        return <span key={i} className="fd-oitem"><span className="fd-oname">{it.qty && it.qty > 1 ? `${it.qty} × ` : ""}{it.name}</span>{price && <span className="fd-oprice">{price}</span>}</span>;
      }) : fromSubject && <span className="fd-oitem"><span className="fd-oname fd-ocat">{fromSubject.count} {fromSubject.count === 1 ? "item" : "items"} · {fromSubject.category}</span></span>}
      <span className="fd-ometa">
        <span className="fd-status" data-tone={STATUS_TONE[status] ?? "info"}>{FEED_ORDER_LABEL[status]}</span>
        {arrival && <span>{verb} {arrival}</span>}
        {total && <span className="fd-ototal">Total {total}</span>}
        {o?.orderNumber && <span className="fd-onum">#{o.orderNumber}</span>}
      </span>
    </span>
  );
}

export function FeedPost({ entry, now, onOpen }: { entry: FeedEntry; now: number; onOpen: (e: FeedEntry) => void }) {
  const from = entry.fromName.trim() || entry.fromEmail;
  const unread = !entry.read;
  const hasOrder = !!entry.order || !!feedOrderFromSubject(entry.subject);
  const summary = feedSummary(entry);
  const chips = hasOrder ? [] : feedChips(entry);
  return (
    <li className="fd-li">
      <div className="fd-card" data-unread={unread ? "true" : "false"} data-failed={entry.error ? "true" : undefined}>
        <button type="button" className="fd-post" data-testid={`feed-post-${entry.id}`} aria-label={`Open email from ${from}: ${entry.subject}`} onClick={() => onOpen(entry)}>
          <BrandIcon domain={entry.fromEmail} name={entry.fromName} size={32} />
          <span className="fd-main">
            <span className="fd-head">
              <span className="fd-name">{from}</span>
              <span className="fd-meta">· <time dateTime={entry.receivedAt}>{feedRelativeTime(entry.receivedAt, now)}</time></span>
              <span className="fd-bucket">{entry.bucketName}</span>
              <InboxChip account={entry.account} />
            </span>
            <span className="fd-title" data-testid="feed-title">{unread && <span className="fd-dot" data-testid="feed-unread-dot" aria-label="Unread" role="img" />}{feedHeadline(entry)}</span>
            {hasOrder ? <FeedOrderBlock entry={entry} /> : summary && <span className="fd-summary">{summary}</span>}
            {chips.length > 0 && <span className="fd-highlights">{chips.map((h, i) => <span key={i} className="fd-hl">{h}</span>)}</span>}
            {entry.error && <span className="fd-warn" role="alert"><AlertTriangle size={12} aria-hidden="true" />Summary failed: {entry.error}</span>}
          </span>
        </button>
        {entry.link && <a className="fd-link" href={entry.link.url} target="_blank" rel="noreferrer" aria-label={entry.link.label} title={entry.link.label}><ExternalLink size={13} aria-hidden="true" />{entry.link.label}</a>}
      </div>
    </li>
  );
}

function Skeletons() {
  return (
    <ul className="fd-list" aria-busy="true" aria-label="Loading feed" data-testid="feed-loading">
      {[0, 1, 2].map(i => (
        <li key={i} className="fd-li"><div className="fd-post fd-skel"><span className="fd-skel-bar" style={{ width: 32, height: 32, borderRadius: "50%", flex: "none" }} /><span className="fd-main"><span className="fd-skel-bar fd-skel-w40" /><span className="fd-skel-bar fd-skel-w70" /><span className="fd-skel-bar" /></span></div></li>
      ))}
    </ul>
  );
}

/** Auto-archived mail as a social-style timeline of summaries. Load failures show on the page with Retry; they never turn into an empty feed. */
export function FeedView({ api, now, onOpenEntry, onOpenRules, sampleEntries, onUnreadChange }: FeedViewProps) {
  const [entries, setEntries] = useState<FeedEntry[]>(sampleEntries ?? []);
  const [nextBefore, setNextBefore] = useState<string | undefined>();
  const [loading, setLoading] = useState(!sampleEntries);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [moreError, setMoreError] = useState<string | undefined>();
  const [readError, setReadError] = useState<string | undefined>();
  /** Host-reported unread count for the picked inbox (all buckets); undefined until the first page, then the loaded entries are counted. */
  const [serverUnread, setServerUnread] = useState<number | undefined>();
  /** Posts marked read here: a poll that was already in flight can return them unread, so every merge re-applies this. */
  const locallyRead = useRef(new Set<string>());
  const merge = useCallback((cur: FeedEntry[], incoming: FeedEntry[]) => markEntriesRead(mergeFeed(cur, incoming), locallyRead.current), []);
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
      setEntries(cur => merge(cur, page.entries));
      if (page.unread !== undefined) setServerUnread(page.unread);
      if (loadedFor.current !== (asked ?? "")) { setNextBefore(page.nextBefore); loadedFor.current = asked ?? ""; }
      setError(undefined);
    } catch (e) {
      console.error("scout-feed.list_failed", { message: msg(e) });
      setError(msg(e));
    } finally { setLoading(false); }
  }, [api, sampleEntries, account, merge]);

  // A cursor belongs to one inbox's list: drop it when the inbox changes, before the new first page sets its own.
  useEffect(() => { loadedFor.current = null; setNextBefore(undefined); setMoreError(undefined); setServerUnread(undefined); }, [account]);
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
      setEntries(cur => merge(cur, page.entries));
      setNextBefore(page.nextBefore);
    } catch (e) {
      console.error("scout-feed.load_more_failed", { message: msg(e) });
      setMoreError(msg(e));
    } finally { setLoadingMore(false); }
  }, [api, nextBefore, loadingMore, sampleEntries, account, merge]);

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
  const shown = useMemo(() => filterFeed(inbox, activeBucket), [inbox, activeBucket]);
  const unread = serverUnread ?? feedUnreadCount(inbox);
  const scopeUnread = feedUnreadCount(shown);
  useEffect(() => { onUnreadChange?.(unread); }, [unread, onUnreadChange]);

  /** Read state is durable on the host (`scout_feed_mark_read`); the UI flips at once and a failure puts it back and says so. */
  const markRead = useCallback(async (ids: string[], hostArgs: Parameters<FeedApi["markRead"]>[0]) => {
    if (ids.length === 0) return;
    const set = new Set(ids);
    ids.forEach(i => locallyRead.current.add(i));
    setEntries(cur => markEntriesRead(cur, set));
    setServerUnread(n => (n === undefined ? n : Math.max(0, n - ids.length)));
    if (sampleEntries) return;
    setReadError(undefined);
    try { await api.markRead(hostArgs); void refresh(); }
    catch (e) {
      console.error("scout-feed.mark_read_failed", { message: msg(e), ids: ids.length });
      ids.forEach(i => locallyRead.current.delete(i));
      setEntries(cur => cur.map(x => (set.has(x.id) ? { ...x, read: false } : x)));
      setServerUnread(n => (n === undefined ? n : n + ids.length));
      setReadError(msg(e));
    }
  }, [api, sampleEntries, refresh]);
  const openPost = useCallback((e: FeedEntry) => { if (!e.read) void markRead([e.id], { ids: [e.id] }); onOpenEntry(e); }, [markRead, onOpenEntry]);
  const markAllRead = () => void markRead(shown.filter(e => !e.read).map(e => e.id), { ...(account ? { account } : {}), ...(activeBucket ? { bucketId: activeBucket } : {}) });
  const empty = !loading && !error && inbox.length === 0;
  const picked = options.some(o => o.id === selected);

  return (
    <div className="sov fd" data-testid="feed-view">
      <div className="fd-col">
        <header className="fd-top"><h3>Feed</h3><p className="sov-muted">Emails that skip your inbox, summarised.</p></header>
        {error && <div className="fd-load-err" role="alert" data-testid="feed-load-error"><span>Could not load the feed: {error}</span><Button size="sm" variant="outline" onClick={() => { setLoading(inbox.length === 0); void refresh(); }}>Retry</Button></div>}
        {readError && <div className="fd-load-err" role="alert" data-testid="feed-read-error"><span>Could not save read state: {readError}</span></div>}
        {(buckets.length > 1 || inbox.length > 0) && (
          <div className="fd-bar">
            {buckets.length > 1 && (
              <div className="fd-filters" role="group" aria-label="Filter by bucket">
                <button type="button" className="fd-filter" aria-pressed={!activeBucket} onClick={() => setBucketId(undefined)}>All</button>
                {buckets.map(b => <button key={b.id} type="button" className="fd-filter" aria-pressed={activeBucket === b.id} onClick={() => setBucketId(b.id)}>{b.name}</button>)}
              </div>
            )}
            <Button size="sm" variant="ghost" className="fd-markall" data-testid="feed-mark-all-read" disabled={scopeUnread === 0} onClick={markAllRead}><CheckCheck size={14} aria-hidden="true" />Mark all as read{scopeUnread > 0 ? ` (${scopeUnread})` : ""}</Button>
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
            <ul className="fd-list">{g.entries.map(e => <FeedPost key={e.id} entry={e} now={now} onOpen={openPost} />)}</ul>
          </section>
        ))}
        {moreError && <div className="fd-load-err" role="alert" data-testid="feed-more-error"><span>Could not load older emails: {moreError}</span><Button size="sm" variant="outline" onClick={() => void loadMore()}>Retry</Button></div>}
        {nextBefore && !moreError && <div ref={sentinel} className="fd-sentinel sov-muted" data-testid="feed-sentinel">{loadingMore ? "Loading older emails…" : ""}</div>}
      </div>
    </div>
  );
}
