import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronRight, Plus } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import type { AutoBucketState, AutoMode } from '../../../desktop/scout/auto-api';
import type { Bucket, BucketsFile, ScoutState, Source } from '../../../desktop/scout/types';
import { isUnboundBucket } from '../../../desktop/scout/model';
import { NO_INBOX, groupBySource } from '../../../desktop/scout/rules/rules-model';
import { sourceDisplayName } from '../../../desktop/scout/source-display';
import { modeKeyOf } from '../../../desktop/scout/buckets/mode-model';
import { loadAutoState, loadSources, pauseBucket, readBuckets, setBucketMode } from '../scout-client';
import { blankBucket, liveBuckets, templateChoices, type BucketTemplate } from '../buckets-edit';
import { assignmentLists } from '../sources-model';
import { useScoutLoad } from '../use-scout-load';
import { errorMessage, type ScoutTabProps } from '../types';
import { BucketEditorSheet } from '../components/BucketEditorSheet';
import { ModeControl } from '../components/ModeControl';
import { NewBucketSheet } from '../components/NewBucketSheet';
import { SwitchRow } from '../components/SwitchRow';
import { FilteredEmpty, useInboxScope } from '../components/InboxScope';
import { inboxMatchesBucket } from '../inbox-filter';

type Data = { file: BucketsFile; auto: Record<string, AutoBucketState>; sources: Source[] };
const loadAll = async (client: ScoutTabProps['client']): Promise<Data> => {
  const [file, state, sources] = await Promise.all([readBuckets(client), loadAutoState(client), loadSources(client)]);
  return { file, auto: Object.fromEntries(state.buckets.map(b => [b.bucket_id, b])), sources };
};
type Editing = { bucket: Bucket; isNew: boolean };

/** What the desktop's UnboundBucket group says: such a bucket owns no mail, whatever its rules. */
export const UNBOUND_NOTE = 'These buckets match no mail and cannot run until you pick an inbox.';

/**
 * Buckets grouped by the inbox they belong to (same groups, headings and order as the desktop Rules page: one heading per inbox, "Several inboxes", "No inbox chosen"),
 * each with its mode and pause, an editor sheet per bucket, and "New bucket" from the Mac's templates. A bucket is never global: it applies only to mail from its inboxes.
 */
export function BucketsTab({ client, snapshot }: ScoutTabProps) {
  const load = useScoutLoad(() => loadAll(client), [client]);
  const loaded = load.status === 'ready' ? load.data : undefined;
  const [data, setData] = useState<Data | undefined>();
  useEffect(() => { if (loaded) setData(loaded); }, [loaded]);
  const [busyId, setBusyId] = useState<string>();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<Editing>();
  const [choosing, setChoosing] = useState(false);
  const { workspaces } = useMemo(() => assignmentLists(snapshot), [snapshot]);
  const scope = useInboxScope();
  const allBuckets = useMemo(() => (data ? liveBuckets(data.file) : []), [data]);
  const buckets = useMemo(() => allBuckets.filter(b => inboxMatchesBucket(scope.filter, b)), [allBuckets, scope.filter]);
  // The group rule is the desktop's `groupBySource`; it only reads `items.sources` from the state, so that is all the phone passes.
  const groups = useMemo(() => groupBySource({ items: { sources: data?.sources ?? [] } } as unknown as ScoutState, buckets), [data, buckets]);

  const refreshAuto = useCallback(async () => {
    const state = await loadAutoState(client);
    setData(d => d && { ...d, auto: Object.fromEntries(state.buckets.map(b => [b.bucket_id, b])) });
  }, [client]);
  const setError = (id: string, message?: string) => setErrors(e => { const { [id]: _drop, ...rest } = e; return message ? { ...rest, [id]: message } : rest; });
  /** Runs a host action for one bucket: controls of that bucket stay disabled meanwhile, the Mac's message is shown, and the state is read again either way. */
  const act = async (id: string, work: () => Promise<unknown>) => {
    setBusyId(id); setError(id);
    try { await work(); } catch (e) { setError(id, errorMessage(e)); }
    try { await refreshAuto(); } catch (e) { setError(id, errorMessage(e)); }
    setBusyId(undefined);
  };
  const changeMode = (b: Bucket, mode: AutoMode) => act(b.id, async () => {
    // The host wants the bucket's current revision: read it again right before activating, like the Mac does.
    const row = (await loadAutoState(client)).buckets.find(x => x.bucket_id === b.id);
    if (!row) throw new Error('The host does not have this bucket yet. Save it first.');
    await setBucketMode(client, { bucket_id: b.id, mode, revision: row.current_revision, ...(row.account ? { account: row.account } : {}), ...(row.project ? { project: row.project } : {}) });
  });
  const togglePause = (b: Bucket, paused: boolean) => act(b.id, () => pauseBucket(client, b.id, paused));
  /** After the editor wrote the file: take the new file and read the host state (a new or deleted bucket changes it). */
  const onFile = (file: BucketsFile) => { setData(d => d && { ...d, file }); void refreshAuto().catch(e => setErrors(x => ({ ...x, '': errorMessage(e) }))); };

  if (load.status === 'error' && !data) return <div><p role="alert" className="companion-scout-error">{load.error}</p><Button variant="outline" onClick={load.reload}>Try again</Button></div>;
  if (!data) return <p role="status" className="companion-scout-status">Loading buckets…</p>;
  const inboxesOf = (b: Bucket): string => isUnboundBucket(b) ? NO_INBOX.label : b.sourceIds.map(id => { const s = data.sources.find(x => x.id === id); return s ? sourceDisplayName(s) : 'Unknown source'; }).join(', ');
  const workspaceOf = (b: Bucket) => (b.workspaceId ? `Workspace: ${workspaces.find(w => w.id === b.workspaceId)?.name ?? 'Unknown workspace'}` : 'All workspaces');
  const hiddenUnbound = scope.filter === 'all' ? 0 : allBuckets.filter(isUnboundBucket).length;
  const startNew = (bucket: Bucket) => { setChoosing(false); setEditing({ bucket, isNew: true }); };
  return <div className="companion-scout-buckets">
    <Button type="button" className="companion-scout-wide" onClick={() => setChoosing(true)}><Plus />New bucket</Button>
    {errors[''] && <p role="alert" className="companion-scout-error">{errors['']}</p>}
    {allBuckets.length === 0 && <p className="companion-scout-note">No buckets yet.</p>}
    {allBuckets.length > 0 && buckets.length === 0 && <FilteredEmpty scope={scope} text={`No buckets in ${scope.name ?? 'this inbox'}. A new bucket starts on this inbox.`} />}
    {hiddenUnbound > 0 && <p className="companion-scout-note" data-testid="hidden-unbound">{hiddenUnbound} {hiddenUnbound === 1 ? 'bucket has' : 'buckets have'} no inbox chosen and {hiddenUnbound === 1 ? 'shows' : 'show'} only under All inboxes.</p>}
    {groups.map(g => <section key={g.key} className="companion-scout-group" aria-label={g.label} data-testid={`group-${g.key}`} data-unbound={g.unbound || undefined}>
      <h2>{g.unbound && <AlertTriangle size={14} aria-hidden="true" />}{g.label}<span>{g.buckets.length}</span></h2>
      {g.unbound && <p className="companion-scout-note companion-scout-warn" data-testid="group-unbound-note">{UNBOUND_NOTE}</p>}
      <ul className="companion-scout-list">{g.buckets.map(b => {
        const row = data.auto[b.id];
        const key = row ? modeKeyOf(row.mode, row.paused) : 'unknown';
        const busy = busyId === b.id;
        return <li key={b.id} className="companion-scout-card" data-mode={key} aria-busy={busy || undefined}>
          <button type="button" className="companion-scout-row" aria-label={`Edit ${b.name}`} onClick={() => setEditing({ bucket: b, isNew: false })}>
            <span className="companion-scout-row-main">
              <span className="companion-scout-row-title">{b.name}</span>
              <span className="companion-scout-row-sub" data-testid={`inboxes-${b.id}`}>{inboxesOf(b)}</span>
              <span className="companion-scout-row-sub">{workspaceOf(b)}{b.enabled ? '' : ' · disabled'}</span>
              {!!row?.pending_proposals && <span className="companion-scout-row-sub">{row.pending_proposals} waiting</span>}
            </span>
            {key === 'paused' && <span className="companion-scout-pill" data-state="paused">Paused</span>}
            <ChevronRight size={16} aria-hidden="true" />
          </button>
          <ModeControl bucket={b} row={row} sources={data.sources} busy={busy} onSelect={mode => void changeMode(b, mode)} />
          {row && row.mode !== 'draft' && <SwitchRow label={`Pause ${b.name}`} checked={row.paused} disabled={busy} onChange={paused => void togglePause(b, paused)} />}
          {busy && <p role="status" className="companion-scout-row-sub">Applying…</p>}
          {errors[b.id] && <p role="alert" className="companion-scout-error">{errors[b.id]}</p>}
        </li>;
      })}</ul>
    </section>)}
    {choosing && <NewBucketSheet templates={templateChoices(data.sources, data.file, scope.filter)} onClose={() => setChoosing(false)} onBlank={() => startNew(blankBucket(data.sources, data.file, scope.filter))} onTemplate={(t: BucketTemplate) => startNew(t.bucket)} />}
    {editing && <BucketEditorSheet key={editing.bucket.id} client={client} bucket={editing.bucket} isNew={editing.isNew} workspaces={workspaces} sources={data.sources} onFile={onFile} onClose={() => setEditing(undefined)} />}
  </div>;
}
