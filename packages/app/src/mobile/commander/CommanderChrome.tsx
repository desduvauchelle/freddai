import { MessageInput } from "../../conversation/MessageComposer";
import { CommanderSettings } from "../../desktop/commander/CommanderSettings";
import { TokenMaxing } from "../../desktop/commander/TokenMaxing";
import { SubThreads, type SubThread } from "../../desktop/commander/SubThreads";
import { ProjectThreads, projectThreadList } from "../../desktop/commander/ProjectThreads";
import { BoardTab, type BoardActions } from "../../desktop/manager/BoardTab";
import { ActivityTab } from "../../desktop/manager/ActivityTab";
import type { ChiefBoard } from "../../desktop/manager/buildManagerBoard";
import { COMMANDER_SCOPE, type ChiefScope } from "../../desktop/commander/scope";
import { ProjectPill } from "../../ProjectPill";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ArrowUpRight, Check, CircleAlert, CircleHelp, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { CommanderStatus, Proposal, Todo } from '../../desktop/commander/api';
import { emailSourceLine, startLevelLabel } from '../../desktop/commander/describeWaiting';
import type { CommanderClient, CompanionClient, CompanionProject } from '../companion';
import { bindCommander, type CommanderData } from './useCommanderData';
import { inlineProposalsFor } from '../../conversation/inlineProposals';
import { formatProposalResult } from '../../conversation/proposalResult';
import '../../desktop/commander/commander.css';
import './commander-mobile.css';

export type CommanderTab = 'settings' | 'notes' | 'threads' | 'board' | 'activity';
/** Same order as the desktop tools panel, without Needs you: an approval is asked inline in the conversation that made it. Settings is Master Chief only. */
export const TABS: { id: CommanderTab; label: string; commanderOnly?: boolean }[] = [
  { id: 'board', label: 'Board' }, { id: 'activity', label: 'Activity' }, { id: 'threads', label: 'Threads' },
  { id: 'notes', label: 'Notes' }, { id: 'settings', label: 'Settings', commanderOnly: true },
];
export const tabsFor = (scope: ChiefScope) => TABS.filter(t => scope.kind === 'commander' || !t.commanderOnly);
/** Sheet and panel names: "Master Chief" or "<Project> manager". */
export const chiefLabel = (scope: ChiefScope, commanderName = 'Master Chief') => scope.kind === 'manager' ? `${scope.projectName} manager` : commanderName;
const msg = (e: unknown) => e instanceof Error ? e.message : String(e);
export const pendingProposals = (proposals: readonly Proposal[]) => proposals.filter(p => p.status === 'pending');

/** Bottom sheet (medium + large detents, grabber) holding Board (with to-do actions), Activity, Threads, Notes (and Settings for Master Chief). Opened from the header avatar. */
export function CommanderSheet({ open, onClose, tab, onTab, scope = COMMANDER_SCOPE, nested = false, children }: {
  open: boolean; onClose: () => void; tab: CommanderTab; onTab: (tab: CommanderTab) => void; scope?: ChiefScope;
  /** Hosted inside the native thread sheet: render in place under the thread header instead of as a second sheet (no backdrop, grabber or detents). */
  nested?: boolean; children: ReactNode;
}) {
  const label = chiefLabel(scope);
  const [large, setLarge] = useState(false), drag = useRef<number | null>(null);
  useEffect(() => { if (!open) setLarge(false); }, [open]);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open, onClose]);
  if (!open) return null;
  const body = <>
      <nav className="companion-commander-tabs" role="tablist" aria-label={`${label} sections`}>
        {tabsFor(scope).map(t => <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} data-tab={t.id} onClick={() => onTab(t.id)}>
          {t.label}
        </button>)}
      </nav>
      <div className="companion-sheet-body">{children}</div>
    </>;
  if (nested) return <div className="companion-sheet-root" data-nested="">
    <section className="companion-sheet" role="region" aria-label={label}>{body}</section>
  </div>;
  const down = (e: ReactPointerEvent) => { drag.current = e.clientY; };
  const up = (e: ReactPointerEvent) => {
    const start = drag.current; drag.current = null;
    if (start === null) return;
    const dy = e.clientY - start;
    if (dy < -30) setLarge(true); else if (dy > 30) { if (large) setLarge(false); else onClose(); } else setLarge(v => !v);
  };
  return <div className="companion-sheet-root">
    <button type="button" className="companion-sheet-backdrop" aria-label={`Close ${label} sheet`} onClick={onClose} />
    <section className="companion-sheet" role="dialog" aria-modal="true" aria-label={label} data-detent={large ? 'large' : 'medium'}>
      <button type="button" className="companion-sheet-grabber" aria-label={large ? 'Shrink sheet' : 'Expand sheet'} onPointerDown={down} onPointerUp={up} onPointerCancel={() => { drag.current = null; }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setLarge(v => !v); } }}><span aria-hidden="true" /></button>
      {body}
    </section>
  </div>;
}

const promptOf = (p: Proposal) => typeof p.arguments?.prompt === 'string' ? p.arguments.prompt : '';

/** One proposal: Yes / No / Edit while pending; afterwards the inline result, a loud error, and a link to the started thread. */
export function ApprovalCard({ proposal, projectName, projectColor, respond, onDecided, onOpenThread }: {
  proposal: Proposal; projectName?: string; projectColor?: string;
  respond: CommanderClient['respond']; onDecided?: (p: Proposal) => void; onOpenThread?: (id: string) => void;
}) {
  const [current, setCurrent] = useState(proposal);
  const [editing, setEditing] = useState(false), [prompt, setPrompt] = useState(promptOf(proposal));
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const shown = proposal.status !== 'pending' ? proposal : current;
  const hasPrompt = typeof proposal.arguments?.prompt === 'string';
  async function answer(approve: boolean, permissionMode?: 'ask') {
    setBusy(true); setError('');
    try {
      const edited = approve && editing && prompt !== promptOf(proposal) ? prompt : undefined;
      const result = await respond({ id: proposal.id, approve, ...(edited !== undefined ? { prompt: edited } : {}), ...(permissionMode ? { permission_mode: permissionMode } : {}) });
      setCurrent(result); setEditing(false); onDecided?.(result);
    } catch (e) { console.error('[commander] proposal respond failed', e); setError(msg(e)); }
    finally { setBusy(false); }
  }
  const pending = shown.status === 'pending';
  const failure = shown.error || (shown.status === 'failed' ? 'The action failed.' : '');
  return <article className="commander-card" data-status={shown.status} aria-label={`Proposal: ${shown.summary}`}>
    <p className="commander-card-summary">{shown.summary}</p>
    <div className="commander-card-meta">
      <ProjectPill name={projectName ?? shown.project} color={projectColor} />
      <span className="commander-chip" data-muted>{shown.tool.replace(/^freddai_/, '').replace(/_/g, ' ')}</span>
      {pending && startLevelLabel(shown) && <span className="commander-chip" data-level={shown.permission_mode ?? undefined}>Starts with {startLevelLabel(shown)}</span>}
    </div>
    {shown.source?.kind === 'email' && <div className="commander-card-source" aria-label="Email this came from">
      <p><strong>From an email</strong> {emailSourceLine({ from: String(shown.source.from ?? ''), subject: String(shown.source.subject ?? ''), account: String(shown.source.account ?? ''), date: String(shown.source.date ?? ''), reason: '' })}</p>
      {String(shown.source.reason ?? '').trim() && <p><strong>Why suggested</strong> {String(shown.source.reason).trim()}</p>}
    </div>}
    {hasPrompt && (editing
      ? <MessageInput className="commander-card-prompt" aria-label="Task prompt" rows={4} value={prompt} disabled={busy} onValueChange={setPrompt} />
      : <blockquote className="commander-card-quote">{prompt}</blockquote>)}
    {pending && <div className="commander-card-actions">
      <button type="button" className="commander-btn" data-variant="yes" disabled={busy} onClick={() => void answer(true)}><Check size={14} aria-hidden="true" />Yes</button>
      <button type="button" className="commander-btn" data-variant="no" disabled={busy} onClick={() => void answer(false)}><X size={14} aria-hidden="true" />No</button>
      {hasPrompt && <button type="button" className="commander-btn" data-variant="ghost" disabled={busy} aria-pressed={editing} onClick={() => setEditing(v => !v)}><Pencil size={13} aria-hidden="true" />{editing ? 'Done editing' : 'Edit'}</button>}
      {shown.permission_mode === 'bypass' && <button type="button" className="commander-link" disabled={busy} onClick={() => void answer(true, 'ask')}>Start with Ask instead</button>}
    </div>}
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
    {!pending && <div className="commander-card-result" data-status={shown.status}>
      {shown.status === 'approved' && <p role="status"><Check size={13} aria-hidden="true" />{formatProposalResult(shown.result)}</p>}
      {shown.status === 'declined' && <p role="status"><X size={13} aria-hidden="true" />Declined.</p>}
      {shown.status === 'failed' && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{failure}</p>}
      <div className="commander-card-actions">
        {shown.thread && onOpenThread && <button type="button" className="commander-link" onClick={() => onOpenThread(shown.thread!)}>Open thread<ArrowUpRight size={12} aria-hidden="true" /></button>}
      </div>
    </div>}
  </article>;
}

/**
 * The one place a held action is asked: a Yes / No card at the end of the transcript of the conversation that made it (children of the transcript, so it scrolls with the chat).
 * `inlineProposalsFor` picks what belongs here (the host's pending list); there is no queue, count or header.
 * Like on the Mac, an answered card goes away at once and the answer lives on as a one-line decision note in the transcript
 * (`onDecided` hands the answered proposal to the page that provides the notes). A proposal answered on another device leaves
 * the pending list at the next poll. A failed respond (network) keeps the card with its inline error.
 */
export function ProposalQuestions({ proposals, thread, isChiefMain, projects, respond, onDecided, onOpenThread }: {
  proposals: readonly Proposal[]; thread: string | null | undefined; isChiefMain: boolean; projects: readonly CompanionProject[];
  respond: CommanderClient['respond']; onDecided?: (p: Proposal) => void; onOpenThread?: (id: string) => void;
}) {
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const cards = inlineProposalsFor(proposals, thread, isChiefMain).filter(p => !answered.has(p.id));
  if (!cards.length) return null;
  return <div className="proposal-questions" role="group" aria-label="Needs your answer">
    {cards.map(p => {
      const project = projects.find(x => x.id === p.project);
      return <ApprovalCard key={p.id} proposal={p} projectName={project?.name} projectColor={project?.color} respond={respond}
        onDecided={result => { if (result.status !== 'pending') setAnswered(old => new Set(old).add(p.id)); onDecided?.(result); }} onOpenThread={onOpenThread} />;
    })}
  </div>;
}

function NotesTab({ data, commander }: { data: CommanderData; commander: CommanderClient }) {
  const [name, setName] = useState<string | null>(null), [body, setBody] = useState(''), [fresh, setFresh] = useState(''), [isNew, setIsNew] = useState(false);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [saved, setSaved] = useState(false), [confirming, setConfirming] = useState(false);
  async function open(n: string) {
    setError(''); setSaved(false); setConfirming(false);
    try { const r = await commander.readNote(n); setIsNew(false); setName(r.name); setBody(r.body); } catch (e) { console.error('[commander] note read failed', e); setError(`Couldn't open note: ${msg(e)}`); }
  }
  async function save() {
    const target = name ?? fresh.trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').toLowerCase();
    if (!target) { setError('Give the note a name first.'); return; }
    setBusy(true); setError('');
    try { const r = await commander.writeNote(target, body); setName(r.name); setIsNew(false); setSaved(true); await data.refresh(); }
    catch (e) { console.error('[commander] note write failed', e); setError(`Couldn't save note: ${msg(e)}`); } finally { setBusy(false); }
  }
  async function remove(n: string) {
    setBusy(true); setError('');
    try { await commander.deleteNote(n); setName(null); setBody(''); setFresh(''); setIsNew(false); setSaved(false); setConfirming(false); await data.refresh(); }
    catch (e) { console.error('[commander] note delete failed', n, e); setError(`Couldn't delete note: ${msg(e)}`); setConfirming(false); } finally { setBusy(false); }
  }
  async function askDelete(n: string) { if (n !== name) await open(n); setConfirming(true); }
  const editing = name !== null || isNew;
  return <div className="commander-notes">
    <ul className="commander-list" aria-label="Notes">
      <li><button type="button" className="commander-btn" data-variant="ghost" onClick={() => { setName(null); setBody(''); setFresh(''); setIsNew(true); setSaved(false); }}><Plus size={13} aria-hidden="true" />New note</button></li>
      {data.notes.map(n => <li key={n.name} className="commander-note-row"><button type="button" className="commander-note-item" aria-current={n.name === name} onClick={() => void open(n.name)}><strong>{n.title || n.name}</strong><small>{n.preview}</small></button><button type="button" className="commander-icon-btn commander-note-delete" aria-label="Delete note" title="Delete note" disabled={busy} onClick={() => void askDelete(n.name)}><Trash2 size={14} aria-hidden="true" /></button></li>)}
    </ul>
    {(error || data.error) && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error || data.error}</p>}
    {editing && <div className="commander-editor">
      {name === null && <input aria-label="Note name" placeholder="Note name" value={fresh} onChange={e => setFresh(e.target.value)} />}
      <textarea aria-label="Note (markdown)" rows={10} value={body} onChange={e => { setBody(e.target.value); setSaved(false); }} spellCheck />
      <div className="commander-card-actions">
        <button type="button" className="commander-btn" data-variant="yes" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save note'}</button>
        {name !== null && !confirming && <button type="button" className="commander-btn" disabled={busy} onClick={() => setConfirming(true)}>Delete</button>}
        {name !== null && confirming && <span className="commander-note-confirm" role="group" aria-label="Confirm delete">
          <span className="commander-muted">Delete this note?</span>
          <button type="button" className="commander-btn" data-variant="no" disabled={busy} onClick={() => void remove(name)}>{busy ? 'Deleting…' : 'Delete'}</button>
          <button type="button" className="commander-btn" data-variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
        </span>}
        {saved && <span role="status" className="commander-muted">Saved</span>}
      </div>
    </div>}
  </div>;
}

/**
 * To-dos whose delegated work finished but nobody confirmed (`needs_review`): the shared Board leaves them out and its Done rows carry no actions, so they
 * are listed here at the very end of the Board tab, in recency order, under no heading and in no count. A small "Not reviewed" chip; Mark done / Dismiss / Open thread stay on the row.
 */
function ReviewRows({ todos, actions, onOpenThread }: { todos: readonly Todo[]; actions?: BoardActions; onOpenThread: (id: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null), [error, setError] = useState('');
  const rows = todos.filter(t => t.status === 'needs_review').sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  if (!rows.length) return null;
  async function run(todo: Todo, fn: (id: string) => Promise<void>, verb: string) {
    setBusy(todo.id); setError('');
    try { await fn(todo.id); } catch (e) { setError(`Couldn't ${verb} "${todo.title}": ${msg(e)}`); } finally { setBusy(null); }
  }
  return <>
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
    <ul className="commander-list chief-review-rows">{rows.map(t => <li key={t.id}><div className="chief-row" data-busy={busy === t.id || undefined}>
      <span className="chief-row-icon"><Check size={13} aria-hidden="true" /></span>
      <span className="chief-row-main">
        {t.thread ? <button type="button" className="chief-row-title chief-row-open" aria-label={`Open thread: ${t.title}`} onClick={() => onOpenThread(t.thread!)}>{t.title}</button> : <span className="chief-row-title">{t.title}</span>}
        <span className="chief-row-meta"><span className="commander-chip" data-muted>Not reviewed</span></span>
      </span>
      {actions && <>
        <button type="button" className="chief-row-dismiss" aria-label="Mark done" title="Mark done" disabled={busy === t.id} onClick={() => void run(t, actions.done, 'mark done')}><Check size={12} aria-hidden="true" /></button>
        <button type="button" className="chief-row-dismiss" aria-label="Dismiss" title="Dismiss" disabled={busy === t.id} onClick={() => void run(t, actions.drop, 'dismiss')}><X size={12} aria-hidden="true" /></button>
      </>}
    </div></li>)}</ul>
  </>;
}

/** Sheet content for the active tab. `board` is built by the caller from the snapshot (it needs threads and schedules this file does not own). */
export function CommanderPanel({ tab, client, data, projects, commanderId, threads = [], allThreads, board, scope = COMMANDER_SCOPE, onOpenThread }: {
  threads?: readonly SubThread[]; /** Every thread in the snapshot; a manager's Threads tab lists all threads of its project from it. */ allThreads?: readonly SubThread[]; tab: CommanderTab; client: CompanionClient; data: CommanderData; projects: readonly CompanionProject[]; commanderId?: string; onOpenThread: (id: string) => void;
  board?: ChiefBoard; scope?: ChiefScope;
}) {
  const raw = client.commander;
  // Every call of a manager panel addresses that manager (the managed project's id); Master Chief's client is untouched.
  const commander = useMemo(() => raw && bindCommander(raw, scope.kind === 'manager' ? scope.projectId : undefined), [raw, scope]);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [tab]);
  const manager = scope.kind === 'manager';
  // Same to-do mutations as the desktop Board (CommanderTools): mark done, dismiss, add. Failures reject so the Board shows them.
  const boardActions = useMemo<BoardActions | undefined>(() => {
    if (!commander) return undefined;
    const save = async (patch: Parameters<CommanderClient['saveTodo']>[0]) => { await commander.saveTodo(patch); await data.refresh(); };
    return {
      done: id => save({ id, status: 'done', completion_basis: 'user_confirmed' }),
      drop: id => save({ id, status: 'dropped' }),
      add: (title, project) => save({ title, project: manager ? scope.projectId : project || null, owner: 'me', status: 'open' }),
      projects: manager ? undefined : projects.map(p => ({ id: p.id, name: p.name })),
      defaultProject: manager ? undefined : commanderId ?? projects[0]?.id,
    };
  }, [commander, data.refresh, manager, scope, projects, commanderId]);
  if (!commander) return null;
  const name = tabsFor(scope).find(t => t.id === tab)?.label;
  return <section className="companion-commander-panel" role="tabpanel" aria-label={name}>
    <h2 ref={heading} tabIndex={-1} className="sr-only">{name}</h2>
    {tab === 'settings' && scope.kind === 'commander' && commander.getCommanderSettings && commander.saveCommanderSettings && <CommanderSettings projects={projects} speechConnection={client.speechConnection} api={commander as Required<Pick<CommanderClient, 'getCommanderSettings' | 'saveCommanderSettings'>>} />}
    {tab === 'settings' && scope.kind === 'commander' && commander.getTokenMaxing && commander.saveTokenMaxing && <TokenMaxing api={commander as Required<Pick<CommanderClient, 'getTokenMaxing' | 'saveTokenMaxing'>>} />}
    {tab === 'board' && <>{data.error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{data.error}</p>}<BoardTab board={board ?? { in_progress: [], next: [], done: [], recurring: [] }} onOpenThread={onOpenThread} actions={boardActions} /><ReviewRows todos={data.todos} actions={boardActions} onOpenThread={onOpenThread} /></>}
    {tab === 'activity' && <ActivityTab entries={data.activity} error={data.activityError} threads={allThreads ?? threads} projects={projects} todos={data.todos} />}
    {tab === 'threads' && (scope.kind === 'manager'
      ? <ProjectThreads threads={projectThreadList(allThreads ?? threads, threads, scope.projectId)} projectName={scope.projectName} onOpenThread={onOpenThread} />
      : <SubThreads threads={threads} projects={projects} onOpenThread={onOpenThread} />)}
    {tab === 'notes' && <NotesTab data={data} commander={commander} />}
  </section>;
}
