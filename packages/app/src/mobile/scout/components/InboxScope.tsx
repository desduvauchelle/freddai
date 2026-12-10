import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import type { Source } from '../../../desktop/scout/types';
import type { CompanionClient } from '../../companion';
import { loadSources } from '../scout-client';
import { useScoutLoad } from '../use-scout-load';
import {
  ALL_INBOXES, MAX_CHIP_INBOXES, chipLabel, inboxFilterName, inboxMatchesSource, inboxNameOfSource, inboxOptions, readInboxFilter, resolveInboxFilter, writeInboxFilter, SHOW_ALL_INBOXES, type InboxOption,
} from '../inbox-filter';
import { ScoutFormSheet } from './ScoutFormSheet';

/** The one inbox selection every phone Scout tab reads: "all" or a source id (the desktop pane's key in localStorage). */
export type InboxScope = {
  /** "all" or the id of a switched-on inbox (a stored id that no longer exists or is off reads as "all"). */
  filter: string;
  options: InboxOption[];
  /** Every source the Mac knows, for naming the inbox of a row. */
  sources: Source[];
  /** The filtered inbox's name, undefined under "all". */
  name: string | undefined;
  select(id: string): void;
  showAll(): void;
  /** Does a row of this source show under the filter? Rows with no inbox show only under "all". */
  matches(sourceId: string | undefined): boolean;
  /** The inbox name for a row's chip: only while "all" is selected and there is more than one inbox. */
  chip(sourceId: string | undefined): string | undefined;
};

const ALL_SCOPE: InboxScope = { filter: ALL_INBOXES, options: [], sources: [], name: undefined, select: () => undefined, showAll: () => undefined, matches: () => true, chip: () => undefined };
const Ctx = createContext<InboxScope>(ALL_SCOPE);
/** Without a provider (a tab on its own) nothing is filtered. */
export const useInboxScope = (): InboxScope => useContext(Ctx);

const storage = (): Storage | undefined => { try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; } };

/** Pure: the scope for these sources and this selection. */
export function buildInboxScope(sources: Source[], stored: string, select: (id: string) => void): InboxScope {
  const options = inboxOptions(sources);
  const filter = resolveInboxFilter(stored, options);
  return {
    filter, options, sources, name: inboxFilterName(filter, options), select, showAll: () => select(ALL_INBOXES),
    matches: id => inboxMatchesSource(filter, id),
    chip: id => (filter === ALL_INBOXES && options.length > 1 ? inboxNameOfSource(sources, id) : undefined),
  };
}

const narrowScreen = (): boolean => typeof matchMedia === 'function' && matchMedia('(max-width: 599px)').matches;

/** The control: chips for up to four inboxes on a wide screen, otherwise one "Inbox: Name" button that opens a bottom sheet. */
export function InboxFilterBar({ scope, layout }: { scope: InboxScope; layout?: 'chips' | 'sheet' }) {
  const [open, setOpen] = useState(false);
  const [narrow, setNarrow] = useState(narrowScreen);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const q = matchMedia('(max-width: 599px)');
    const on = () => setNarrow(q.matches);
    q.addEventListener?.('change', on);
    return () => q.removeEventListener?.('change', on);
  }, []);
  const { options, filter } = scope;
  if (options.length < 2) return null;
  const mode = layout ?? (options.length > MAX_CHIP_INBOXES || narrow ? 'sheet' : 'chips');
  const entries = [{ id: ALL_INBOXES, name: 'All', full: 'All inboxes' }, ...options.map(o => ({ id: o.id, name: chipLabel(o, options), full: o.name }))];
  const current = entries.find(e => e.id === filter) ?? entries[0]!;
  const choice = (e: typeof entries[number], close?: () => void) => <button key={e.id} type="button" role="radio" aria-checked={filter === e.id} aria-label={e.full} className="scout-inbox-option" data-selected={filter === e.id || undefined}
    onClick={() => { scope.select(e.id); close?.(); }}>{filter === e.id && <Check aria-hidden size={16} />}<span>{close ? e.full : e.name}</span></button>;
  return <div className="scout-inbox-bar" data-layout={mode} data-testid="inbox-filter">
    {mode === 'chips'
      ? <div role="radiogroup" aria-label="Inbox" className="scout-inbox-chips">{entries.map(e => choice(e))}</div>
      : <>
          <button type="button" className="scout-inbox-button" aria-haspopup="dialog" aria-label={`Inbox: ${current.full}`} onClick={() => setOpen(true)}><span>Inbox: {current.name === 'All' ? 'All' : current.full}</span><ChevronDown aria-hidden size={16} /></button>
          {open && <ScoutFormSheet open onClose={() => setOpen(false)} title="Inbox" description="Show Scout mail from one inbox or from all of them.">
            <div role="radiogroup" aria-label="Inbox" className="scout-inbox-list">{entries.map(e => choice(e, () => setOpen(false)))}</div>
          </ScoutFormSheet>}
        </>}
  </div>;
}

/** The empty state of a filtered list: names the inbox and offers the way out. */
export function FilteredEmpty({ scope, text }: { scope: InboxScope; text: string }) {
  return <div className="scout-inbox-empty" data-testid="inbox-empty" role="status"><p>{text}</p><Button size="sm" variant="outline" onClick={scope.showAll}>{SHOW_ALL_INBOXES}</Button></div>;
}

/**
 * Loads the Mac's sources once, owns the selection (persisted under `freddai.scout.inboxFilter`) and puts the filter control at the top of
 * whatever tab it wraps. A load failure is shown with the Mac's text and the tab still renders unfiltered.
 */
export function ScoutInboxScope({ client, children, store }: { client: CompanionClient; children: ReactNode; store?: Pick<Storage, 'getItem' | 'setItem'> }) {
  const load = useScoutLoad(() => loadSources(client), [client]);
  const [stored, setStored] = useState(() => readInboxFilter(store ?? storage()));
  const [writeError, setWriteError] = useState<string>();
  const select = useCallback((id: string) => {
    setStored(id);
    const err = writeInboxFilter(store ?? storage(), id);
    if (err) { console.error('scout.inbox_filter.store_failed', { message: err }); setWriteError(err); } else setWriteError(undefined);
  }, [store]);
  const sources = load.status === 'ready' ? load.data : undefined;
  const scope = useMemo(() => (sources ? buildInboxScope(sources, stored, select) : ALL_SCOPE), [sources, stored, select]);
  if (load.status === 'loading') return <p role="status" className="companion-scout-status">Loading inboxes…</p>;
  return <Ctx.Provider value={scope}>
    {load.status === 'error' && <div role="alert" className="scout-banner scout-error"><span>Could not load your inboxes: {load.error}</span><Button size="sm" variant="outline" onClick={load.reload}>Retry</Button></div>}
    <InboxFilterBar scope={scope} />
    {writeError && <p role="alert" className="scout-error">Your inbox choice could not be saved: {writeError}</p>}
    {children}
  </Ctx.Provider>;
}
