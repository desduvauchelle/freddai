import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@freddai/ui/components/dialog';
import type { Proposal } from '../../../desktop/scout/auto-api';
import type { Item, ItemsFile } from '../../../desktop/scout/types';
import { listProposals, loadAutoState, readInbox, syncNow, type SyncResult } from '../scout-client';
import { errorMessage, type ScoutTabProps } from '../types';
import { ProposalRow } from '../components/ProposalRow';
import { ItemSheet } from '../components/ItemSheet';
import { useProposalActions } from '../components/use-proposal-actions';
import { FilteredEmpty, useInboxScope } from '../components/InboxScope';
import { accountOf, dateTimeLabel, draftProblem, isOpenState, outgoingCount, senderOf } from '../components/scout-format';

type Saved = { open: Proposal[]; handled: Proposal[]; inbox: ItemsFile | null; bucketNames: Map<string, string>; historyError?: string };
const DAY = 86_400_000;

/** The proposals and inbox the Mac holds right now. Waiting proposals are required; the handled history (last 24 hours) is shown when it loads and its failure is reported. */
async function loadSaved(client: ScoutTabProps['client']): Promise<Saved> {
  const [pending, stale, running, inbox, auto] = await Promise.all([
    listProposals(client, { state: 'pending' }), listProposals(client, { state: 'stale' }), listProposals(client, { state: 'executing' }),
    readInbox(client), loadAutoState(client),
  ]);
  let done: Proposal[] = [], historyError: string | undefined;
  try {
    const since = Date.now() - DAY;
    done = (await Promise.all((['executed', 'partial', 'failed'] as const).map(state => listProposals(client, { state })))).flat().filter(p => (p.decided_at ?? p.created_at) > since);
  } catch (e) { historyError = `Could not load what was handled already: ${errorMessage(e)}`; }
  return { open: [...pending, ...stale], handled: [...running, ...done], inbox, bucketNames: new Map(auto.buckets.map(b => [b.bucket_id, b.name])), historyError };
}

const syncProblems = (r: SyncResult): string[] => r.sources.filter(s => s.error).map(s => `${s.sourceId}: ${s.error}`);

/** Inflow: what Scout wants your OK on, grouped by bucket. Shows the saved state at once, then checks mail in the background. */
export function InflowTab({ client }: ScoutTabProps) {
  const actions = useProposalActions(client);
  const scope = useInboxScope();
  const [saved, setSaved] = useState<Saved | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | undefined>();
  const [syncedAt, setSyncedAt] = useState<number | undefined>();
  const [open, setOpen] = useState<string | undefined>();
  /** The bucket whose "Approve all" is waiting for the owner to confirm that mail will be sent. */
  const [confirmAll, setConfirmAll] = useState<string | undefined>();
  const alive = useRef(true);
  const running = useRef(false);
  const actionsRef = useRef(actions); actionsRef.current = actions;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const refresh = useCallback(async (): Promise<boolean> => {
    try {
      const next = await loadSaved(client);
      if (!alive.current) return false;
      actionsRef.current.reset();
      setSaved(next); setLoadError(undefined);
      return true;
    } catch (e) { if (alive.current) setLoadError(errorMessage(e)); return false; }
  }, [client]);

  /** Check mail on the Mac, then reload. A failure is shown as the Mac wrote it. */
  const sync = useCallback(async () => {
    if (running.current) return;
    running.current = true; setSyncing(true); setSyncError(undefined);
    try {
      const r = await syncNow(client);
      if (!alive.current) return;
      const problems = syncProblems(r);
      setSyncError(problems.length ? problems.join('\n') : undefined);
      setSyncedAt(r.syncedAt);
      await refresh();
    } catch (e) { if (alive.current) setSyncError(errorMessage(e)); }
    finally { running.current = false; if (alive.current) setSyncing(false); }
  }, [client, refresh]);

  useEffect(() => { void refresh().then(ok => { if (ok && alive.current) void sync(); }); }, [refresh, sync]);

  const items = useMemo(() => new Map<string, Item>((saved?.inbox?.items ?? []).map(i => [i.id, i])), [saved]);
  const now = Date.now();
  const seen = new Set<string>();
  const all = [...(saved?.open ?? []), ...(saved?.handled ?? [])].filter(p => !seen.has(p.id) && !!seen.add(p.id)).map(p => actions.view(p)).filter(p => !actions.gone(p.id));
  // The inbox of a row is its email's own `sourceId`; a proposal whose email is gone has no inbox and shows only under "All inboxes".
  const inInbox = (p: Proposal) => scope.matches(items.get(p.item_id)?.sourceId);
  const visible = all.filter(inInbox);
  const waiting = visible.filter(p => isOpenState(p.state));
  const handled = visible.filter(p => !isOpenState(p.state) && p.state !== 'rejected').slice(0, 30);
  const filtered = scope.filter !== 'all';
  const groups = useMemo(() => {
    const m = new Map<string, Proposal[]>();
    for (const p of waiting) m.set(p.bucket_id, [...(m.get(p.bucket_id) ?? []), p]);
    const order = [...(saved?.bucketNames.keys() ?? [])];
    return [...m.entries()].sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting.map(p => p.id + p.state).join('|'), saved]);

  const sheetProposal = open ? all.find(p => p.id === open) : undefined;
  const sheetItem = sheetProposal ? items.get(sheetProposal.item_id) : undefined;
  const account = sheetItem && saved?.inbox ? accountOf(sheetItem, saved.inbox.sources) : undefined;

  if (loadError && !saved) return <div className="scout-tab"><p role="alert" className="scout-error">{loadError}</p><Button size="sm" variant="outline" onClick={() => void refresh()}>Retry</Button></div>;
  if (!saved) return <p role="status" className="companion-scout-status">Loading inflow…</p>;

  return <div className="scout-tab scout-inflow" data-testid="inflow">
    <div className="scout-toolbar">
      {syncing ? <p role="status" className="scout-syncing"><Loader2 aria-hidden className="scout-spin" />Checking mail…</p>
        : <p className="scout-muted">{syncedAt ? `Checked ${dateTimeLabel(syncedAt)}` : 'Saved state from your Mac'}</p>}
      <Button size="sm" variant="outline" className="scout-refresh" disabled={syncing} onClick={() => void sync()}><RefreshCw aria-hidden />Check mail</Button>
    </div>
    {syncError && <div role="alert" className="scout-banner scout-error" data-testid="sync-error"><b>Could not check mail.</b> {syncError.split('\n').map((l, i) => <span key={i} className="scout-line">{l}</span>)}</div>}
    {loadError && <p role="alert" className="scout-banner scout-error">Could not refresh: {loadError}</p>}
    {saved.historyError && <p role="alert" className="scout-banner scout-error">{saved.historyError}</p>}
    {actions.notice && <p role="status" className="scout-notice">{actions.notice}</p>}
    {[...saved.bucketNames.keys()].filter(k => !groups.some(g => g[0] === k) && actions.batch(k)?.message).map(k => <p key={k} role="status" className="scout-notice">{saved.bucketNames.get(k)}: {actions.batch(k)?.message}</p>)}
    {waiting.length === 0 && filtered && <FilteredEmpty scope={scope} text={`Nothing is waiting for your OK in ${scope.name ?? 'this inbox'}.`} />}
    {waiting.length === 0 && !filtered && <div className="scout-clear" data-testid="all-clear">
      <span className="scout-check-circle"><Check aria-hidden /></span>
      <h2>All clear.</h2>
      <p className="scout-muted">{handled.length ? `You checked ${handled.length} of my calls. Your buckets handled the rest.` : 'Nothing is waiting for your OK. Your buckets handled the rest.'}</p>
    </div>}
    {groups.map(([bucketId, list]) => {
      const name = saved.bucketNames.get(bucketId) ?? bucketId;
      const pending = list.filter(p => p.state === 'pending');
      const approvable = pending.filter(p => !draftProblem(p)).length;
      const sending = outgoingCount(pending.filter(p => !draftProblem(p)));
      const batch = actions.batch(bucketId);
      return <section key={bucketId} className="scout-group" aria-label={name}>
        <header className="scout-group-head">
          <h2>{name} <span className="scout-count">{list.length}</span></h2>
          <Button size="sm" variant="outline" disabled={!!batch?.running || approvable === 0} onClick={() => { if (sending > 0) setConfirmAll(bucketId); else void actions.approveAll(bucketId, list); }}>{batch?.running ? 'Approving…' : `Approve all${approvable ? ` (${approvable})` : ''}`}</Button>
        </header>
        {batch?.message && <p role="status" className="scout-notice">{batch.message}</p>}
        {batch?.error && <p role="alert" className="scout-error">{batch.error}</p>}
        <ul className="scout-list">{list.map(p => <ProposalRow key={p.id} proposal={p} item={items.get(p.item_id)} actions={actions} now={now} inbox={scope.chip(items.get(p.item_id)?.sourceId)} onOpen={() => setOpen(p.id)} />)}</ul>
      </section>;
    })}
    {handled.length > 0 && <section className="scout-group" aria-label="Handled">
      <header className="scout-group-head"><h2>Handled <span className="scout-count">{handled.length}</span></h2></header>
      <ul className="scout-list">{handled.map(p => <ProposalRow key={p.id} proposal={p} item={items.get(p.item_id)} actions={actions} now={now} inbox={scope.chip(items.get(p.item_id)?.sourceId)} onOpen={() => setOpen(p.id)} />)}</ul>
    </section>}
    {confirmAll && (() => {
      const list = (groups.find(g => g[0] === confirmAll)?.[1] ?? []).filter(p => p.state === 'pending' && !draftProblem(p));
      const n = outgoingCount(list);
      const close = () => setConfirmAll(undefined);
      return <Dialog open onOpenChange={o => { if (!o) close(); }}>
        <DialogContent data-testid="approve-all-confirm">
          <DialogHeader>
            <DialogTitle>Approve all and send?</DialogTitle>
            <DialogDescription>This will send {n} {n === 1 ? 'email' : 'emails'}. Approve all {list.length}? A sent email cannot be undone.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={close}>Cancel</Button>
            <Button onClick={() => { const key = confirmAll; close(); void actions.approveAll(key, groups.find(g => g[0] === key)?.[1] ?? []); }}>Send {n === 1 ? 'email' : `${n} emails`} and approve</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>;
    })()}
    {sheetProposal && <ItemSheet client={client} proposal={sheetProposal} actions={actions} onClose={() => setOpen(undefined)}
      title={sheetItem?.title ?? sheetProposal.evidence[0]?.text ?? 'Item'} subtitle={[senderOf(sheetItem), sheetItem ? dateTimeLabel(sheetItem.receivedAt) : ''].filter(Boolean).join(' · ') || undefined}
      mail={sheetItem && account ? { account, threadId: sheetItem.externalThreadId, messageId: sheetItem.externalId } : undefined} />}
  </div>;
}
