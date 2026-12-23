import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Archive, Loader2, ThumbsDown, ThumbsUp, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Checkbox } from "@freddai/ui/components/checkbox";
import { Switch } from "@freddai/ui/components/switch";
import { Tabs, TabsList, TabsTrigger } from "@freddai/ui/components/tabs";
import type { Bucket, Item, Source } from "../types";
import { addArchivedExamples, exampleOf, removeArchivedExample, setExample } from "../buckets/bucket-model";
import { archivedErrorText, archivedSender, listArchivedMail, toArchivedExample, type ArchivedRow, type ListArchived } from "../inflow/archived";
import { fmtListDate } from "../inflow/NoBucketList";
import { decodeHtmlEntities } from "../html-entities";
import { itemBelongsToBucketInbox } from "../model";

type Tab = "all" | "positive" | "negative";
type Shown = { sender: string; title: string; at: number; preview?: string };
type Row = { id: string; item?: Item; shown?: Shown };

const senderOf = (i: Item) => i.from?.name ?? i.from?.email ?? "Unknown sender";

/** Gmail addresses of the bucket's inboxes, which scope the archived-mail search. `undefined` = the bucket has no inbox picked (search every account). */
export function archivedAccountsFor(bucket: Bucket, sources: Source[]): string[] | undefined {
  if (bucket.sourceIds.length === 0) return undefined;
  return bucket.sourceIds.slice(0, 1).map(id => sources.find(s => s.id === id)).filter((s): s is Source => !!s && s.kind === "gmail" && !!s.account).map(s => s.account);
}

interface ArchivedState { rows: ArchivedRow[]; next?: string; loading: boolean; error?: string; accountErrors: { account: string; message: string }[] }
/** Archived Gmail mail of the bucket's inboxes, paginated with the host's page token. Nothing is requested until `enabled`. Failures stay visible (`error` / `accountErrors`). */
function useArchivedMail(enabled: boolean, accounts: string[] | undefined, list: ListArchived) {
  const [st, setSt] = useState<ArchivedState>({ rows: [], loading: false, accountErrors: [] });
  const seq = useRef(0);
  const key = accounts ? accounts.join("|") : "*";
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const listRef = useRef(list);
  listRef.current = list;
  const load = useCallback(async (token?: string) => {
    const mine = ++seq.current;
    setSt(p => ({ ...p, loading: true, error: undefined }));
    try {
      const page = await listRef.current({ accounts: accountsRef.current, pageToken: token });
      if (mine !== seq.current) return;
      setSt(p => ({ rows: token ? [...p.rows, ...page.rows.filter(r => !p.rows.some(x => x.messageId === r.messageId))] : page.rows, next: page.nextPageToken, loading: false, accountErrors: [...(token ? p.accountErrors : []), ...(page.errors ?? [])] }));
    } catch (e) {
      if (mine !== seq.current) return;
      const message = archivedErrorText(e);
      console.error("scout-examples.archived_failed", { accounts: accountsRef.current, message });
      setSt(p => ({ ...p, loading: false, error: message }));
    }
  }, []);
  useEffect(() => {
    if (!enabled) { seq.current++; setSt({ rows: [], loading: false, accountErrors: [] }); return; }
    void load();
    return () => { seq.current++; };
  }, [enabled, key, load]);
  return { ...st, loadMore: () => st.next && void load(st.next), retry: () => void load(st.rows.length ? st.next : undefined) };
}

/** Examples for one bucket: label recent items as positive or negative; the live preview reads these lists. */
/** `allItems` resolves examples older than the recent window (else a saved snapshot is shown); `onOpenItem` opens the email. */
export interface ExamplesColumnProps {
  bucket: Bucket; items: Item[]; allItems?: Item[]; onChange: (next: Bucket) => void; onOpenItem?: (itemId: string) => void;
  /** Roomy list for the "Sample data" tab: one row per mail with its own Positive / Negative buttons, counts on every sub-tab and a "Show archived" switch. Absent = the compact column of the create drawer. */
  roomy?: boolean;
  /** The Scout sources, to scope archived mail to the bucket's inboxes (roomy only). */
  sources?: Source[];
  /** Archived-mail reader (defaults to the host's `scout_list_archived`). */
  listArchived?: ListArchived;
  /** Runs a mail sync; offered in the empty state (roomy only). */
  onSync?: () => void;
  syncing?: boolean;
}

export function ExamplesColumn({ bucket, items: allShown, allItems, onChange, onOpenItem, roomy, sources = [], listArchived = listArchivedMail, onSync, syncing }: ExamplesColumnProps) {
  const pending = !!bucket.suggested && bucket.suggestion?.status === "pending";
  const [tab, setTab] = useState<Tab>(pending ? "positive" : "all");
  const [selected, setSelected] = useState<string[]>([]);
  // One inbox per bucket: mail of any other account never shows here, even when a stale example id still points at it.
  const items = useMemo(() => allShown.filter(i => itemBelongsToBucketInbox(bucket, i)), [allShown, bucket]);
  const byId = useMemo(() => new Map([...(allItems ?? []), ...allShown].map(i => [i.id, i])), [allShown, allItems]);
  const ownMail = (id: string) => { const it = byId.get(id); return !it || itemBelongsToBucketInbox(bucket, it); };
  const snapshots = useMemo(() => new Map((bucket.suggestion?.matched ?? []).map(m => [m.id, m])), [bucket.suggestion]);
  const showOf = (id: string, item?: Item): Shown | undefined => {
    if (item) return { sender: senderOf(item), title: item.title, at: item.receivedAt, preview: item.preview };
    const m = snapshots.get(id);
    return m ? { sender: m.from, title: m.subject, at: Date.parse(m.receivedAt) } : undefined;
  };
  const positive = (bucket.examples?.positive ?? []).filter(ownMail);
  const negative = (bucket.examples?.negative ?? []).filter(ownMail);
  const archived = tab === "positive" ? bucket.examples?.archived ?? [] : [];
  const positiveCount = positive.length + (bucket.examples?.archived?.length ?? 0);
  const rows: Row[] = tab === "all"
    ? items.map(item => ({ id: item.id, item, shown: showOf(item.id, item) }))
    : (tab === "positive" ? positive : negative).map(id => { const item = byId.get(id); return { id, item, shown: showOf(id, item) }; });
  const rowIds = rows.map(r => r.id);
  const chosen = selected.filter(id => rowIds.includes(id));
  const allChecked = rows.length > 0 && chosen.length === rows.length;
  const toggle = (id: string, on: boolean) => setSelected(on ? [...selected, id] : selected.filter(s => s !== id));
  const apply = (kind: "positive" | "negative" | null) => { onChange(setExample(bucket, chosen, kind)); setSelected([]); };
  const changeTab = (t: string) => { setTab(t as Tab); setSelected([]); };
  const [showArchived, setShowArchived] = useState(false);
  const archivedAccounts = useMemo(() => archivedAccountsFor(bucket, sources), [bucket, sources]);
  const noGmail = !!archivedAccounts && archivedAccounts.length === 0;
  const archivedMail = useArchivedMail(!!roomy && showArchived && tab === "all" && !noGmail, archivedAccounts, listArchived);
  const inboxIds = useMemo(() => new Set(items.map(i => i.externalId).filter(Boolean)), [items]);
  const archivedRows = archivedMail.rows.filter(r => !inboxIds.has(r.messageId));
  const savedArchived = new Set((bucket.examples?.archived ?? []).map(a => a.messageId));
  const empty = tab === "all" ? (roomy ? (bucket.sourceIds.length === 0 ? "This bucket has no inbox yet. Pick one under Inbox to see its mail here." : "No mail has been synced from this inbox yet.") : "No recent items.") : tab === "positive" ? "No positive examples yet. Mark items in All that belong in this bucket." : "No negative examples yet. Mark items in All that do not belong.";

  const toolbar = chosen.length > 0 && (
    <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-md border bg-card px-3 py-1.5 text-xs shadow-xs" role="toolbar" aria-label="Selection actions">
      <span className="font-medium">{chosen.length} selected</span>
      {tab === "all" ? (
        <>
          <Button size="sm" variant="outline" onClick={() => apply("positive")}>Mark positive</Button>
          <Button size="sm" variant="outline" onClick={() => apply("negative")}>Mark negative</Button>
        </>
      ) : <Button size="sm" variant="outline" onClick={() => apply(null)}>Remove</Button>}
      <Button size="sm" variant="ghost" onClick={() => setSelected([])}>Clear</Button>
    </div>
  );
  const markButtons = (id: string, label: string, kind: "positive" | "negative" | null) => (
    <span className="ex-mark" role="group" aria-label={`Mark ${label}`}>
      <Button size="icon-sm" variant={kind === "positive" ? "secondary" : "ghost"} aria-pressed={kind === "positive"} aria-label={`Mark positive: ${label}`} title="Belongs in this bucket" onClick={() => onChange(setExample(bucket, [id], kind === "positive" ? null : "positive"))}><ThumbsUp size={14} aria-hidden /></Button>
      <Button size="icon-sm" variant={kind === "negative" ? "secondary" : "ghost"} aria-pressed={kind === "negative"} aria-label={`Mark negative: ${label}`} title="Does not belong in this bucket" onClick={() => onChange(setExample(bucket, [id], kind === "negative" ? null : "negative"))}><ThumbsDown size={14} aria-hidden /></Button>
    </span>
  );

  if (roomy) {
    const anyRows = rows.length > 0 || archived.length > 0 || (tab === "all" && showArchived && archivedRows.length > 0);
    return (
      <section className="ex ex-roomy" aria-label="Sample data" data-testid="sample-data">
        <div className="ex-bar">
          <Checkbox aria-label="Select all" checked={allChecked ? true : chosen.length > 0 ? "indeterminate" : false} disabled={rows.length === 0} onCheckedChange={v => setSelected(v === true ? rowIds : [])} />
          <Tabs value={tab} onValueChange={changeTab}>
            <TabsList className="h-8 gap-1 rounded-full">
              <TabsTrigger value="all" className="rounded-full px-3">All {items.length}</TabsTrigger>
              <TabsTrigger value="positive" className="rounded-full px-3">Positive {positiveCount}</TabsTrigger>
              <TabsTrigger value="negative" className="rounded-full px-3">Negative {negative.length}</TabsTrigger>
            </TabsList>
          </Tabs>
          <span className="ex-spacer" />
          {tab === "all" && (
            <label className="ex-archived-toggle">
              <Switch size="sm" checked={showArchived} disabled={noGmail} aria-label="Show archived" onCheckedChange={setShowArchived} />
              <span>Show archived</span>
            </label>
          )}
        </div>
        <p className="rl-muted">{pending ? "Why I suggested this" : tab === "all" ? "Recent mail from this bucket's inboxes. Mark what belongs (positive) and what does not (negative) to teach the bucket." : tab === "positive" ? "Mail that belongs in this bucket." : "Mail that does not belong in this bucket."}</p>
        {tab === "all" && noGmail && <p className="rl-muted" data-testid="archived-unavailable">Archived mail is only available for Gmail inboxes.</p>}
        {toolbar}
        {!anyRows && !archivedMail.loading && !archivedMail.error ? (
          <div className="ex-empty" data-testid="examples-empty">
            <p>{empty}</p>
            {tab === "all" && bucket.sourceIds.length > 0 && items.length === 0 && onSync && (
              <Button size="sm" variant="outline" disabled={syncing} onClick={onSync}>{syncing ? <><Loader2 size={14} className="animate-spin" aria-hidden />Syncing…</> : "Sync now"}</Button>
            )}
          </div>
        ) : (
          <ul className="ex-list" role="list">
            {rows.map(({ id, shown }) => {
              const kind = exampleOf(bucket, id);
              const label = shown ? `${shown.sender}: ${shown.title}` : "Unavailable item";
              return (
                <li key={id} className="ex-row" data-testid={`example-row-${id}`}>
                  <Checkbox aria-label={`Select ${label}`} checked={chosen.includes(id)} onCheckedChange={v => toggle(id, v === true)} />
                  {shown ? (
                    <button type="button" className="ex-main" disabled={!onOpenItem || !byId.has(id)} aria-label={`Open ${label}`} onClick={() => onOpenItem?.(id)}>
                      <span className="ex-line">
                        <span className="ex-sender">{shown.sender}</span>
                        {tab === "all" && kind && <span data-slot="badge" className={`ex-badge${kind === "positive" ? " ex-badge-on" : ""}`}>{kind === "positive" ? "Positive" : "Negative"}</span>}
                        <span className="ex-date">{Number.isFinite(shown.at) ? fmtListDate(shown.at, Date.now()) : ""}</span>
                      </span>
                      <span className="ex-line ex-sub"><span className="ex-subject">{shown.title}</span>{shown.preview && <span className="ex-preview">{shown.preview}</span>}</span>
                    </button>
                  ) : <div className="ex-main ex-gone">Unavailable item</div>}
                  {shown && markButtons(id, label, kind)}
                </li>
              );
            })}
            {archived.map(a => (
              <li key={`archived-${a.messageId}`} className="ex-row" data-testid={`archived-example-${a.messageId}`}>
                <span className="ex-pad" aria-hidden />
                <div className="ex-main">
                  <span className="ex-line">
                    <span className="ex-sender">{archivedSender(a)}</span>
                    <span data-slot="badge" className="ex-badge"><Archive size={12} aria-hidden />Archived</span>
                    {Number.isFinite(a.date) && a.date > 0 && <span className="ex-date">{fmtListDate(a.date, Date.now())}</span>}
                  </span>
                  <span className="ex-line ex-sub"><span className="ex-subject">{a.subject}</span>{a.snippet && <span className="ex-preview">{decodeHtmlEntities(a.snippet)}</span>}</span>
                </div>
                <Button size="icon-sm" variant="ghost" aria-label={`Remove archived example ${a.subject || archivedSender(a)}`} onClick={() => onChange(removeArchivedExample(bucket, a.messageId))}><X size={14} aria-hidden /></Button>
              </li>
            ))}
            {tab === "all" && showArchived && archivedRows.length > 0 && (
              <li className="ex-divider" aria-hidden><Archive size={12} />Archived mail</li>
            )}
            {tab === "all" && showArchived && archivedRows.map(r => {
              const on = savedArchived.has(r.messageId);
              const label = `${archivedSender(r)}: ${r.subject}`;
              return (
                <li key={`arch-${r.account}-${r.messageId}`} className="ex-row" data-testid={`archived-row-${r.messageId}`}>
                  <span className="ex-pad" aria-hidden />
                  <div className="ex-main">
                    <span className="ex-line">
                      <span className="ex-sender">{archivedSender(r)}</span>
                      <span data-slot="badge" className="ex-badge"><Archive size={12} aria-hidden />Archived</span>
                      {on && <span data-slot="badge" className="ex-badge ex-badge-on">Positive</span>}
                      {Number.isFinite(r.date) && r.date > 0 && <span className="ex-date">{fmtListDate(r.date, Date.now())}</span>}
                    </span>
                    <span className="ex-line ex-sub"><span className="ex-subject">{r.subject}</span>{r.snippet && <span className="ex-preview">{decodeHtmlEntities(r.snippet)}</span>}</span>
                  </div>
                  <span className="ex-mark" role="group" aria-label={`Mark ${label}`}>
                    <Button size="icon-sm" variant={on ? "secondary" : "ghost"} aria-pressed={on} aria-label={`Mark positive: ${label}`} title="Belongs in this bucket. Archived mail can only be marked positive." onClick={() => onChange(on ? removeArchivedExample(bucket, r.messageId) : addArchivedExamples(bucket, [toArchivedExample(r, Date.now())]))}><ThumbsUp size={14} aria-hidden /></Button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {tab === "all" && showArchived && !noGmail && (
          <div className="ex-archived-foot" data-testid="archived-status">
            {archivedMail.loading && <p className="rl-muted" role="status"><Loader2 size={12} className="animate-spin" aria-hidden /> Loading archived mail…</p>}
            {archivedMail.error && <div className="rl-log-err" role="alert"><span>Could not load archived mail: {archivedMail.error}</span><Button size="sm" variant="outline" onClick={archivedMail.retry}>Retry</Button></div>}
            {archivedMail.accountErrors.map((e, i) => <p key={i} className="rl-warn" role="alert">Could not read archived mail for {e.account}: {e.message}</p>)}
            {!archivedMail.loading && !archivedMail.error && archivedMail.rows.length === 0 && archivedMail.accountErrors.length === 0 && <p className="rl-muted" data-testid="archived-empty">No archived mail found for these inboxes.</p>}
            {!archivedMail.loading && archivedMail.next && <div><Button size="sm" variant="outline" onClick={archivedMail.loadMore}>Load more archived mail</Button></div>}
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="flex min-h-0 flex-col gap-3" aria-label="Examples">
      <header className="flex items-center gap-2">
        <Checkbox aria-label="Select all" checked={allChecked ? true : chosen.length > 0 ? "indeterminate" : false} disabled={rows.length === 0} onCheckedChange={v => setSelected(v === true ? rowIds : [])} />
        <h3 className="text-sm font-semibold">Examples</h3>
        <span className="text-xs text-muted-foreground">{positiveCount} positive · {negative.length} negative</span>
      </header>
      <Tabs value={tab} onValueChange={changeTab}>
        <TabsList className="h-8 gap-1 rounded-full">
          <TabsTrigger value="all" className="rounded-full px-3">All</TabsTrigger>
          <TabsTrigger value="positive" className="rounded-full px-3">Positive {positiveCount}</TabsTrigger>
          <TabsTrigger value="negative" className="rounded-full px-3">Negative {negative.length}</TabsTrigger>
        </TabsList>
      </Tabs>
      <p className="text-xs text-muted-foreground">{pending ? "Why I suggested this" : "Live preview: what this bucket would catch"}</p>
      {toolbar}
      {rows.length === 0 && archived.length === 0 ? <p className="py-6 text-center text-xs text-muted-foreground">{empty}</p> : (
        <ul className="flex min-h-0 flex-col overflow-y-auto" role="list">
          {rows.map(({ id, shown }) => {
            const kind = exampleOf(bucket, id);
            const label = shown ? `${shown.sender}: ${shown.title}` : "Unavailable item";
            return (
              <li key={id} className="flex items-center gap-2 border-b px-2 py-2 last:border-b-0 hover:bg-accent/50" data-testid={`example-row-${id}`}>
                <Checkbox aria-label={`Select ${label}`} checked={chosen.includes(id)} onCheckedChange={v => toggle(id, v === true)} />
                {shown ? (
                  <button type="button" className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-sm text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default"
                    disabled={!onOpenItem || !byId.has(id)} aria-label={`Open ${label}`} onClick={() => onOpenItem?.(id)}>
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold">{shown.sender}</span>
                      {tab === "all" && kind && <span data-slot="badge" className={`shrink-0 rounded-full border px-1.5 text-[10px] leading-4 ${kind === "positive" ? "bg-secondary text-secondary-foreground" : "text-muted-foreground"}`}>{kind === "positive" ? "Positive" : "Negative"}</span>}
                      <span className="shrink-0 text-[11px] text-muted-foreground/80">{Number.isFinite(shown.at) ? fmtListDate(shown.at, Date.now()) : ""}</span>
                    </span>
                    <span className="flex min-w-0 items-baseline gap-1.5 text-xs">
                      <span className="min-w-0 truncate">{shown.title}</span>
                      {shown.preview && <span className="min-w-0 flex-1 truncate text-muted-foreground">{shown.preview}</span>}
                    </span>
                  </button>
                ) : <div className="text-sm italic text-muted-foreground">Unavailable item</div>}
              </li>
            );
          })}
          {archived.map(a => (
            <li key={`archived-${a.messageId}`} className="flex items-center gap-2 border-b px-2 py-2 last:border-b-0" data-testid={`archived-example-${a.messageId}`}>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5 pl-6">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">{archivedSender(a)}</span>
                  <span data-slot="badge" className="inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 text-[10px] leading-4 text-muted-foreground"><Archive size={12} aria-hidden />Archived</span>
                  {Number.isFinite(a.date) && a.date > 0 && <span className="shrink-0 text-[11px] text-muted-foreground/80">{fmtListDate(a.date, Date.now())}</span>}
                </span>
                <span className="flex min-w-0 items-baseline gap-1.5 text-xs"><span className="min-w-0 truncate">{a.subject}</span>{a.snippet && <span className="min-w-0 flex-1 truncate text-muted-foreground">{decodeHtmlEntities(a.snippet)}</span>}</span>
              </div>
              <Button size="icon-sm" variant="ghost" aria-label={`Remove archived example ${a.subject || archivedSender(a)}`} onClick={() => onChange(removeArchivedExample(bucket, a.messageId))}><X size={14} aria-hidden /></Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
