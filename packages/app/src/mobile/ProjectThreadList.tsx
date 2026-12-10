import { orderProjectThreads, PROJECT_THREAD_PAGE_SIZE } from '../projectThreads';
import { useState } from 'react';
import { PinIcon } from '../conversation/PinControl';
import { Button } from '@freddai/ui/components/button';
import { Dot } from '../desktop/ThreadStatus';
import { threadListStatus } from '../desktop/types';
import { HandoffChip } from '../conversation/HandoffCard';
import { companionStatusRead, type CompanionSnapshot } from './companion';
import { companionThreadFaded, pendingThreads } from './native-threads';
import type { Outgoing } from './outbox';

const PAGE = PROJECT_THREAD_PAGE_SIZE;

function relativeTime(at: number, now: number) {
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  if (minutes < 43200) return `${Math.round(minutes / 1440)}d`;
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** The project's threads, pinned then active then recent. Header-less: the native sheet (or the web header) shows the project name. */
export function ProjectThreadList({ project, snapshot, outbox = [], read = {}, connected, now = Date.now(), onOpen, onNew, onTogglePin, justCompleted }: {
  project: string; snapshot: CompanionSnapshot; outbox?: Outgoing[]; read?: Record<string, number>; connected: boolean; now?: number;
  onOpen: (id: string) => void; onNew: () => void; onTogglePin?: (id: string, pinned: boolean) => void;
  /** Ids that just finished (see useCompletionPing); those rows sweep green and show a "done" badge. */
  justCompleted?: ReadonlyMap<string, number>;
}) {
  const [visible, setVisible] = useState(PAGE);
  const effectiveRead = companionStatusRead(snapshot, read);
  const pending = pendingThreads(project, outbox, new Set(snapshot.threads.map(t => t.id)), connected, now);
  const threads = snapshot.threads.filter(t => t.project === project && !['archived', 'deleted'].includes(t.status) && !pending.some(p => p.id === t.id));
  const rows = orderProjectThreads([
    ...pending.map(t => ({ id: t.id, title: t.title, status: t.status as string, listStatus: t.status as string, at: t.updatedAt, updated: t.updatedAt, queued: 1, faded: false, pinned: undefined })),
    ...threads.map(t => ({ ...t, listStatus: threadListStatus(t, effectiveRead) as string, at: t.updated, faded: companionThreadFaded(t, effectiveRead) })),
  ], effectiveRead, t => t.queued);
  if (!rows.length) return <div className="companion-project-empty"><p>No threads yet</p><Button onClick={onNew} disabled={!connected}>New thread</Button></div>;
  const shown = rows.slice(0, visible);
  return <div className="companion-project-threads" aria-label="Project threads">
    {shown.map(row => { const celebrate = !!justCompleted?.has(row.id); return <button key={row.id} className={`companion-row${celebrate ? ' companion-row-celebrate' : ''}`} data-faded={row.faded} onClick={() => row.id.startsWith('outbox:') ? onNew() : onOpen(row.id)}>
      <span className="companion-project-dot"><Dot status={row.listStatus} celebrate={celebrate} /></span>
      <span><strong title={row.title}>{row.title}</strong></span>
      {onTogglePin && typeof row.pinned === 'boolean' && <span role="button" tabIndex={0} className="companion-pin" aria-label={row.pinned ? 'Unpin thread' : 'Pin thread'} onClick={e => { e.preventDefault(); e.stopPropagation(); onTogglePin(row.id, !row.pinned); }} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onTogglePin(row.id, !row.pinned); } }}><PinIcon pinned={row.pinned} size={14} /></span>}
      {snapshot.vault_handoffs?.some(h => h.thread === row.id && h.state === 'waiting') && <HandoffChip />}
      {celebrate && <span className="companion-done-badge" aria-hidden="true">✓ done</span>}
      {row.listStatus === 'unread'  && <span className="companion-unread-dot" role="img" aria-label="Unread" />}
      <time dateTime={new Date(row.at).toISOString()}>{relativeTime(row.at, now)}</time>
    </button>; })}
    {rows.length > visible && <Button variant="ghost" onClick={() => setVisible(v => v + PAGE)}>Show more</Button>}
    {visible > PAGE && rows.length > PAGE && <Button variant="ghost" onClick={() => setVisible(PAGE)}>Show less</Button>}
  </div>;
}
