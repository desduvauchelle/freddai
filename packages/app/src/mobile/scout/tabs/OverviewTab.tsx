import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import type { Bucket, BucketsFile, Item, ItemsFile, Note } from '../../../desktop/scout/types';
import { isVisible, needsYou, noteExcerpt } from '../../../desktop/scout/overview/overview-model';
import { isNoteUnread } from '../../../desktop/scout/notes/notes-api';
import { listNotes, readBuckets, readInbox } from '../scout-client';
import { errorMessage, type ScoutTabProps } from '../types';
import { ItemSheet } from '../components/ItemSheet';
import { NoteSheet } from '../components/NoteSheet';
import { useProposalActions, type ProposalActions } from '../components/use-proposal-actions';
import { InboxChip } from '../components/InboxChip';
import { FilteredEmpty, useInboxScope } from '../components/InboxScope';
import { inboxMatchesBucket } from '../inbox-filter';
import { bucketCoversSource } from '../../../desktop/scout/model';
import { accountOf, dateTimeLabel, senderOf, shortAgo } from '../components/scout-format';

const STATUS_LABEL: Record<Item['status'], string> = { new: 'New', handled: 'Handled', waiting: 'Waiting', to_check: 'To check', needs_review: 'Needs you', done: 'Done', ignored: 'Ignored', snoozed: 'Snoozed' };
const UNASSIGNED = '';

type Data = { inbox: ItemsFile | null; notes: Note[]; buckets: BucketsFile | null; notesError?: string; bucketsError?: string };

/** The inbox is required (an error shows and Retry reloads it); notes and buckets are shown when they load and their failure is reported. */
async function loadOverview(client: ScoutTabProps['client']): Promise<Data> {
  const [inbox, notes, buckets] = await Promise.allSettled([readInbox(client), listNotes(client), readBuckets(client)]);
  if (inbox.status === 'rejected') throw inbox.reason;
  return {
    inbox: inbox.value,
    notes: notes.status === 'fulfilled' ? notes.value : [], notesError: notes.status === 'rejected' ? `Could not load notes: ${errorMessage(notes.reason)}` : undefined,
    buckets: buckets.status === 'fulfilled' ? buckets.value : null, bucketsError: buckets.status === 'rejected' ? `Could not load buckets: ${errorMessage(buckets.reason)}` : undefined,
  };
}

const activeSource = (inbox: ItemsFile, item: Item): boolean => { const s = inbox.sources.find(x => x.id === item.sourceId); return !s || (!s.paused && !s.removed); };
const byUrgency = (a: Item, b: Item) => Number(needsYou(b)) - Number(needsYou(a)) || b.receivedAt - a.receivedAt;
const suggestedBuckets = (f: BucketsFile | null): Bucket[] => (f?.buckets ?? []).filter(b => b.suggested && (!b.suggestion || b.suggestion.status === 'pending'));

function ItemLine({ item, bucketName, inbox, now, onOpen, undo, undone, actions }: { item: Item; bucketName?: string; inbox?: string; now: number; onOpen: () => void; undo: boolean; undone: boolean; actions: ProposalActions }) {
  const row = actions.row(item.proposalId ?? '');
  return <li className="scout-row" data-testid={`item-${item.id}`}>
    <button type="button" className="scout-row-main" onClick={onOpen} aria-label={`Open ${senderOf(item) || 'item'}: ${item.title}`}>
      <span className="scout-row-head"><b className="scout-trunc">{senderOf(item) || 'Unknown sender'}</b><span className="scout-muted">{shortAgo(item.receivedAt, now)}</span></span>
      <span className="scout-subject scout-trunc">{item.title}</span>
      <span className="scout-summary scout-trunc"><span className="scout-pill" data-status={item.status}>{STATUS_LABEL[item.status]}</span>{bucketName && <span className="scout-muted"> · {bucketName}</span>}</span>
      {inbox && <InboxChip name={inbox} />}
    </button>
    {item.autoRun && <div className="scout-autorun">
      <p className="scout-auto-text"><Sparkles aria-hidden size={12} /> {undone ? 'Restored to inbox' : `${item.autoRun.text} · ${Math.round(item.autoRun.confidence * 100)}%`}</p>
      {undo && !undone && <Button size="sm" variant="outline" disabled={!!row.busy} onClick={() => void actions.undo({ id: item.proposalId! })}>{row.busy ? 'Undoing…' : 'Undo'}</Button>}
      {row.error && <p className="scout-error" role="alert">Could not undo: {row.error}</p>}
    </div>}
  </li>;
}

/** Your view: live items per workspace (focus above backlog), what Scout ran by itself (with Undo), notes, and suggested buckets. */
export function OverviewTab({ client, snapshot }: ScoutTabProps) {
  const actions = useProposalActions(client);
  const scope = useInboxScope();
  const [data, setData] = useState<Data | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [item, setItem] = useState<Item | undefined>();
  const [note, setNote] = useState<Note | undefined>();
  const [undone, setUndone] = useState<Set<string>>(new Set());
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    setError(undefined);
    try { const d = await loadOverview(client); if (alive.current) setData(d); }
    catch (e) { if (alive.current) setError(errorMessage(e)); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);

  const model = useMemo(() => {
    if (!data) return undefined;
    const inbox = data.inbox;
    // An item's inbox is its own `sourceId`. Notes belong to a bucket, not to one email, so they show only under "All inboxes".
    const items = (inbox?.items ?? []).filter(i => inbox && activeSource(inbox, i) && scope.matches(i.sourceId));
    const notes = scope.filter === 'all' ? data.notes : [];
    const live = items.filter(isVisible);
    const names = new Map<string, string>();
    for (const w of inbox?.workspaces ?? []) names.set(w.id, w.name);
    for (const w of snapshot.workspaces ?? []) names.set(w.id, w.name);
    const order = [...(snapshot.workspaces ?? []).map(w => w.id), ...(inbox?.workspaces ?? []).slice().sort((a, b) => a.order - b.order).map(w => w.id)];
    const ids = [...new Set([...order, ...items.map(i => i.workspaceId), ...notes.map(n => n.workspaceId ?? UNASSIGNED)])]
      .map(id => names.has(id) ? id : UNASSIGNED).filter((id, i, a) => a.indexOf(id) === i);
    const known = (id: string | null | undefined) => (id && names.has(id) ? id : UNASSIGNED);
    return ids.map(id => {
      const mine = live.filter(i => known(i.workspaceId) === id);
      const shown = new Set(mine.map(i => i.id));
      return {
        id, name: id === UNASSIGNED ? 'Unassigned' : names.get(id)!,
        focus: mine.filter(i => i.lane === 'focus').sort(byUrgency), backlog: mine.filter(i => i.lane !== 'focus').sort(byUrgency),
        auto: items.filter(i => known(i.workspaceId) === id && i.autoRun && !shown.has(i.id)).sort((a, b) => b.receivedAt - a.receivedAt),
        notes: notes.filter(n => known(n.workspaceId) === id),
      };
    }).filter(w => w.focus.length || w.backlog.length || w.auto.length || w.notes.length);
  }, [data, snapshot.workspaces, scope]);

  if (error && !data) return <div className="scout-tab"><p role="alert" className="scout-error">{error}</p><Button size="sm" variant="outline" onClick={() => void load()}>Retry</Button></div>;
  if (!data || !model) return <p role="status" className="companion-scout-status">Loading overview…</p>;

  const now = Date.now();
  // A bucket owns only mail from its own inboxes: if the Mac's file names an owner that does not cover the email's inbox, the phone does not show that bucket as the owner (and says so in the log).
  const bucketName = (i: Item) => {
    const b = i.ownerBucketId ? data.buckets?.buckets.find(x => x.id === i.ownerBucketId) : undefined;
    if (!b) return undefined;
    if (!bucketCoversSource(b, i.sourceId)) { console.warn('scout.overview.owner_not_covering', { itemId: i.id, bucketId: b.id, sourceId: i.sourceId }); return undefined; }
    return b.name;
  };
  const canUndo = (i: Item) => !!i.autoRun?.undoable && !!i.proposalId;
  const suggestions = suggestedBuckets(data.buckets).filter(b => inboxMatchesBucket(scope.filter, b));
  const doUndo: ProposalActions = { ...actions, undo: async p => { const ok = await actions.undo(p); if (ok) setUndone(s => new Set(s).add(p.id)); return ok; } };
  const lineWith = (i: Item) => <ItemLine key={i.id} item={i} bucketName={bucketName(i)} inbox={scope.chip(i.sourceId)} now={now} onOpen={() => setItem(i)} undo={canUndo(i)} undone={undone.has(i.proposalId ?? '')} actions={doUndo} />;
  const account = item && data.inbox ? accountOf(item, data.inbox.sources) : undefined;

  return <div className="scout-tab scout-overview" data-testid="overview">
    {data.notesError && <p role="alert" className="scout-banner scout-error">{data.notesError}</p>}
    {data.bucketsError && <p role="alert" className="scout-banner scout-error">{data.bucketsError}</p>}
    {model.length === 0 && scope.filter !== 'all' && <FilteredEmpty scope={scope} text={`Nothing live in ${scope.name ?? 'this inbox'} right now.`} />}
    {model.length === 0 && scope.filter === 'all' && <p className="scout-muted" data-testid="overview-empty">Nothing live right now.</p>}
    {scope.filter !== 'all' && data.notes.length > 0 && <p className="scout-note" data-testid="notes-hidden">Notes are not tied to one inbox. They show under All inboxes.</p>}
    {model.map(w => <section key={w.id} className="scout-group" aria-label={w.name} data-testid={`workspace-${w.id || 'unassigned'}`}>
      <header className="scout-group-head"><h2>{w.name} <span className="scout-count">{w.focus.length + w.backlog.length}</span></h2></header>
      {w.focus.length > 0 && <><h3 className="scout-lane">Focus</h3><ul className="scout-list">{w.focus.map(lineWith)}</ul></>}
      {w.backlog.length > 0 && <><h3 className="scout-lane">Backlog</h3><ul className="scout-list">{w.backlog.map(lineWith)}</ul></>}
      {w.auto.length > 0 && <><h3 className="scout-lane">Auto-ran</h3><ul className="scout-list">{w.auto.map(lineWith)}</ul></>}
      {w.notes.length > 0 && <><h3 className="scout-lane">Notes</h3><ul className="scout-list">{w.notes.map(n => <li key={n.id} className="scout-row">
        <button type="button" className="scout-row-main" onClick={() => setNote(n)} aria-label={`Open note ${n.title}`}>
          <span className="scout-row-head"><b className="scout-trunc">{n.title}</b>{isNoteUnread(n) && <span className="scout-unread" aria-label="Unread" />}</span>
          <span className="scout-summary scout-trunc">{noteExcerpt(n.markdown.replace(/^\s*#+\s+[^\n]*\n+/, ''), 120)}</span>
        </button></li>)}</ul></>}
    </section>)}
    {suggestions.length > 0 && <section className="scout-group" aria-label="Suggested buckets" data-testid="suggested-buckets">
      <header className="scout-group-head"><h2>Suggested buckets <span className="scout-count">{suggestions.length}</span></h2></header>
      <p className="scout-muted">You can set these up in the Buckets tab.</p>
      <ul className="scout-list">{suggestions.map(b => <li key={b.id} className="scout-row"><div className="scout-row-main"><b className="scout-trunc">{b.name}</b><span className="scout-summary">{b.suggestion?.summary ?? b.description ?? b.catches?.summary ?? ''}</span></div></li>)}</ul>
    </section>}
    {item && <ItemSheet client={client} title={item.title} subtitle={[senderOf(item), dateTimeLabel(item.receivedAt)].filter(Boolean).join(' · ')}
      mail={item.data.kind === 'email' && account ? { account, threadId: item.externalThreadId, messageId: item.externalId } : undefined} fallbackText={item.preview} onClose={() => setItem(undefined)} />}
    {note && <NoteSheet client={client} note={note} onClose={() => setNote(undefined)}
      onRead={n => { setNote(cur => cur && cur.id === n.id ? n : cur); setData(d => d && ({ ...d, notes: d.notes.map(x => x.id === n.id ? n : x) })); }} />}
  </div>;
}
