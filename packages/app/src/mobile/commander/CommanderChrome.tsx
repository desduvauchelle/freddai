import { MessageInput } from "../../conversation/MessageComposer";
import { CommanderSettings } from "../../desktop/commander/CommanderSettings";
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
import { groupReviewTodos } from '../../desktop/commander/reviewGroups';
import { emailSourceLine, type WaitingContext } from '../../desktop/commander/describeWaiting';
import { NeedsYouCard } from './NeedsYouCard';
import { toWaitingThreads } from './waitingThreads';
import type { CommanderClient, CompanionClient, CompanionProject } from '../companion';
import { bindCommander, type CommanderData } from './useCommanderData';
import '../../desktop/commander/commander.css';
import './commander-mobile.css';

export type CommanderTab = 'settings' | 'notes' | 'waiting' | 'threads' | 'board' | 'activity';
/** Same order as the desktop tools panel. "waiting" keeps its id and is shown as "Needs you". Settings is Master Chief only. */
export const TABS: { id: CommanderTab; label: string; commanderOnly?: boolean }[] = [
  { id: 'waiting', label: 'Needs you' }, { id: 'board', label: 'Board' }, { id: 'activity', label: 'Activity' }, { id: 'threads', label: 'Threads' },
  { id: 'notes', label: 'Notes' }, { id: 'settings', label: 'Settings', commanderOnly: true },
];
export const tabsFor = (scope: ChiefScope) => TABS.filter(t => scope.kind === 'commander' || !t.commanderOnly);
/** Sheet and panel names: "Master Chief" or "<Project> manager". */
export const chiefLabel = (scope: ChiefScope, commanderName = 'Master Chief') => scope.kind === 'manager' ? `${scope.projectName} manager` : commanderName;
const msg = (e: unknown) => e instanceof Error ? e.message : String(e);
export const pendingProposals = (proposals: readonly Proposal[]) => proposals.filter(p => p.status === 'pending');
export { reviewTodos } from '../../desktop/commander/reviewGroups';
export const waitingCount = (data: Pick<CommanderData, 'proposals' | 'todos' | 'state'>) =>
  data.state?.status.needs_you ?? pendingProposals(data.proposals).length + groupReviewTodos(data.todos, data.proposals).length;

/** Bottom sheet (medium + large detents, grabber) holding Needs you, Board (with to-do actions), Activity, Threads, Notes (and Settings for Master Chief). Opened from the header avatar. */
export function CommanderSheet({ open, onClose, tab, onTab, waiting, scope = COMMANDER_SCOPE, nested = false, children }: {
  open: boolean; onClose: () => void; tab: CommanderTab; onTab: (tab: CommanderTab) => void; waiting: number; scope?: ChiefScope;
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
          {t.label}{t.id === 'waiting' && waiting > 0 && <b aria-label={`${waiting} waiting`}>{waiting}</b>}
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
export function ApprovalCard({ proposal, projectName, projectColor, respond, onDecided, onOpenThread, onDismiss }: {
  proposal: Proposal; projectName?: string; projectColor?: string;
  respond: CommanderClient['respond']; onDecided?: (p: Proposal) => void; onOpenThread?: (id: string) => void; onDismiss?: () => void;
}) {
  const [current, setCurrent] = useState(proposal);
  const [editing, setEditing] = useState(false), [prompt, setPrompt] = useState(promptOf(proposal));
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const shown = proposal.status !== 'pending' ? proposal : current;
  const hasPrompt = typeof proposal.arguments?.prompt === 'string';
  async function answer(approve: boolean) {
    setBusy(true); setError('');
    try {
      const edited = approve && editing && prompt !== promptOf(proposal) ? prompt : undefined;
      const result = await respond({ id: proposal.id, approve, ...(edited !== undefined ? { prompt: edited } : {}) });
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
    </div>}
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
    {!pending && <div className="commander-card-result" data-status={shown.status}>
      {shown.status === 'approved' && <p role="status"><Check size={13} aria-hidden="true" />{shown.result || 'Approved.'}</p>}
      {shown.status === 'declined' && <p role="status"><X size={13} aria-hidden="true" />Declined.</p>}
      {shown.status === 'failed' && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{failure}</p>}
      <div className="commander-card-actions">
        {shown.thread && onOpenThread && <button type="button" className="commander-link" onClick={() => onOpenThread(shown.thread!)}>Open thread<ArrowUpRight size={12} aria-hidden="true" /></button>}
        {onDismiss && <button type="button" className="commander-link" onClick={onDismiss}>Dismiss</button>}
      </div>
    </div>}
  </article>;
}

const STATUS_LABEL: Record<Todo['status'], string> = { open: 'Open', in_progress: 'In progress', needs_review: 'Needs review', done: 'Done', dropped: 'Dropped' };

export function TodoRow({ todo, commander, onChange, onOpenThread, onError }: {
  todo: Todo; commander: CommanderClient; onChange: () => void; onOpenThread: (id: string) => void; onError: (e: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  async function set(patch: Partial<Todo>) {
    setBusy(true);
    try { await commander.saveTodo({ id: todo.id, ...patch }); onChange(); } catch (e) { console.error('[commander] todo save failed', e); onError(`Couldn't update "${todo.title}": ${msg(e)}`); } finally { setBusy(false); }
  }
  const finished = todo.status === 'done' || todo.status === 'dropped';
  return <li className="commander-todo" data-status={todo.status}>
    <div className="commander-todo-head">
      <strong>{todo.title}</strong>
      <span className="commander-chip" data-owner={todo.owner}>{todo.owner === 'me' ? 'You' : todo.owner === 'commander' ? 'Master Chief' : 'Thread'}</span>
      <span className="commander-chip" data-muted>{STATUS_LABEL[todo.status]}</span>
      {todo.due && <span className="commander-chip" data-muted>Due {new Date(todo.due).toLocaleDateString()}</span>}
      {todo.thread && <button type="button" className="commander-link" onClick={() => onOpenThread(todo.thread!)}>Open thread<ArrowUpRight size={12} aria-hidden="true" /></button>}
    </div>
    {todo.description && <p className="commander-todo-desc">{todo.description}</p>}
    {todo.verification.length > 0 && <ul className="commander-checklist" aria-label="Verification">
      {todo.verification.map((v, i) => <li key={i} data-status={v.status}>
        {v.status === 'met' ? <Check size={12} aria-hidden="true" /> : v.status === 'missing' ? <X size={12} aria-hidden="true" /> : <CircleHelp size={12} aria-hidden="true" />}
        <span>{v.requirement}{v.evidence ? <em> — {v.evidence}</em> : null}</span><span className="sr-only">{v.status}</span>
      </li>)}
    </ul>}
    {!finished && <div className="commander-card-actions">
      <button type="button" className="commander-btn" data-variant="yes" disabled={busy} aria-label={`Mark "${todo.title}" done`} onClick={() => void set({ status: 'done', completion_basis: 'user_confirmed' })}><Check size={13} aria-hidden="true" />Mark done</button>
      {todo.status === 'needs_review' && <button type="button" className="commander-btn" data-variant="ghost" disabled={busy} aria-label={`Reopen "${todo.title}"`} onClick={() => void set({ status: 'open' })}>Needs more work</button>}
      <button type="button" className="commander-btn" data-variant="no" disabled={busy} aria-label={`Drop "${todo.title}"`} onClick={() => void set({ status: 'dropped' })}>Drop</button>
    </div>}
  </li>;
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

function WaitingTab({ data, commander, projects, threads, commanderName, onOpenThread, onReply, respond }: { data: CommanderData; commander: CommanderClient; projects: readonly CompanionProject[]; threads: readonly SubThread[]; commanderName: string; onOpenThread: (id: string) => void; onReply?: (thread: string, text: string) => Promise<void>; respond: CommanderClient['respond'] }) {
  const [error, setError] = useState('');
  // Decided cards stay until dismissed so the result or error is never lost when the proposal leaves the pending list.
  const seen = useRef(new Map<string, Proposal>()), [dismissed, setDismissed] = useState<Set<string>>(new Set());
  for (const p of data.proposals) if (p.status === 'pending' || seen.current.has(p.id)) seen.current.set(p.id, p);
  const cards = [...seen.current.values()].filter(p => !dismissed.has(p.id));
  const review = groupReviewTodos(data.todos, data.proposals);
  const proj = (id: string | null) => projects.find(p => p.id === id);
  const ctx = useMemo<WaitingContext>(() => ({
    threadsById: Object.fromEntries(toWaitingThreads(threads).map(t => [t.id, t])), projectsById: Object.fromEntries(projects.map(p => [p.id, p])),
    todosById: Object.fromEntries(data.todos.map(t => [t.id, t])), commanderName,
    proposalsByTodoId: Object.fromEntries(data.proposals.filter(p => p.status === 'pending' && p.todo_id).map(p => [p.todo_id!, p])),
  }), [threads, projects, data.todos, data.proposals, commanderName]);
  if (!cards.length && !review.length) return <>{data.error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{data.error}</p>}<p className="commander-empty">Nothing is waiting on you.</p></>;
  return <div className="commander-stack">
    {(error || data.error) && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error || data.error}</p>}
    {cards.map(p => <ApprovalCard key={p.id} proposal={p} projectName={proj(p.project)?.name} projectColor={proj(p.project)?.color} respond={respond}
      onDecided={result => { seen.current.set(p.id, result); void data.refresh(); }} onOpenThread={onOpenThread}
      onDismiss={p.status !== 'pending' ? () => setDismissed(old => new Set(old).add(p.id)) : undefined} />)}
    {review.length > 0 && <ul className="commander-list" aria-label="To-dos to review">{review.map(g => <NeedsYouCard key={g.key} todo={g.primary} merged={g.merged} ctx={ctx} commander={commander} onChanged={() => void data.refresh()} onOpenThread={onOpenThread} onReply={onReply} />)}</ul>}
  </div>;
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
  // Same path as the conversation composer: client.reply (queued while the thread runs, a new turn when idle) on iPhone, iPad and Android alike.
  const onReply = useMemo(() => client.reply ? async (thread: string, prompt: string) => { await client.reply({ thread, prompt, requestId: crypto.randomUUID() }); } : undefined, [client]);
  if (!commander) return null;
  const name = tabsFor(scope).find(t => t.id === tab)?.label;
  return <section className="companion-commander-panel" role="tabpanel" aria-label={name}>
    <h2 ref={heading} tabIndex={-1} className="sr-only">{name}</h2>
    {tab === 'settings' && scope.kind === 'commander' && commander.getCommanderSettings && commander.saveCommanderSettings && <CommanderSettings projects={projects} speechConnection={client.speechConnection} api={commander as Required<Pick<CommanderClient, 'getCommanderSettings' | 'saveCommanderSettings'>>} />}
    {tab === 'board' && <>{data.error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{data.error}</p>}<BoardTab board={board ?? { in_progress: [], next: [], done: [], recurring: [] }} onOpenThread={onOpenThread} actions={boardActions} /></>}
    {tab === 'activity' && <ActivityTab entries={data.activity} error={data.activityError} threads={allThreads ?? threads} projects={projects} todos={data.todos} />}
    {tab === 'threads' && (scope.kind === 'manager'
      ? <ProjectThreads threads={projectThreadList(allThreads ?? threads, threads, scope.projectId)} projectName={scope.projectName} onOpenThread={onOpenThread} />
      : <SubThreads threads={threads} projects={projects} onOpenThread={onOpenThread} />)}
    {tab === 'notes' && <NotesTab data={data} commander={commander} />}
    {tab === 'waiting' && <WaitingTab data={data} commander={commander} projects={projects} threads={allThreads ?? threads} commanderName={chiefLabel(scope)} onOpenThread={onOpenThread} onReply={onReply} respond={commander.respond} />}
  </section>;
}
