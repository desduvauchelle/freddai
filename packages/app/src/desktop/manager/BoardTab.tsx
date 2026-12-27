import { useState, type FormEvent } from "react";
import { Check, CircleAlert, X } from "lucide-react";
import { agoLabel, type ChiefBoard } from "./buildManagerBoard";
import type { ManagerItem, RecurringItem } from "./types";
import { ProjectPill } from "../../ProjectPill";
import { ThreadCardView } from "../../conversation/ThreadCard";
import type { ThreadLinkStatus } from "../../conversation/ThreadLinksContext";
import type { Todo } from "../commander/api";
import { reviewTodos } from "../commander/reviewGroups";
import "../commander/commander.css";

export const DONE_SHOWN = 5;

/** True when the detail line just restates the title (ignoring case, trailing ellipses and truncation). */
export function detailRepeatsTitle(title: string, detail?: string): boolean {
  if (!detail) return true;
  const norm = (v: string) => v.trim().replace(/(…|\.{3})+$/, "").trim().toLowerCase();
  const t = norm(title), d = norm(detail);
  if (!d) return true;
  return t.startsWith(d) || d.startsWith(t);
}

/** To-do actions the host wires in; without them rows are read-only (mobile). */
export interface BoardActions {
  done: (todoId: string) => Promise<void>;
  drop: (todoId: string) => Promise<void>;
  add: (title: string, project?: string) => Promise<void>;
  /** Touch screens (no hover, so no tooltip): the two actions are written out as "Mark done" and "Close" instead of bare icons. */
  labelled?: boolean;
  /** Master Chief: pick the project for a new to-do. Omit for a manager (project is fixed). */
  projects?: { id: string; name: string }[];
  defaultProject?: string;
}

const SECTION_STATUS: Record<ManagerItem["section"], string> = { in_progress: "In progress", next: "To do", done: "Done" };

/** Mark done / Dismiss for a to-do card's footer. Icons with a tooltip on the desktop; written out where there is no hover (`labelled`). */
function TodoActions({ onDone, onDrop, busy, labelled }: { onDone: () => void; onDrop: () => void; busy?: boolean; labelled?: boolean }) {
  if (labelled) return <>
    <button type="button" className="thread-card-action" data-labelled="true" data-variant="primary" disabled={busy} onClick={onDone}><Check size={14} aria-hidden="true" />Mark done</button>
    <button type="button" className="thread-card-action" data-labelled="true" disabled={busy} onClick={onDrop}><X size={14} aria-hidden="true" />Close</button>
  </>;
  return <>
    <button type="button" className="thread-card-action" aria-label="Mark done" title="Mark done" disabled={busy} onClick={onDone}><Check size={14} aria-hidden="true" /></button>
    <button type="button" className="thread-card-action" aria-label="Dismiss" title="Dismiss" disabled={busy} onClick={onDrop}><X size={14} aria-hidden="true" /></button>
  </>;
}

/** One board row, drawn by the chat's shared thread card: title, then status, project and time; the description only on demand. */
function Row({ item, onOpenThread, onDone, onDrop, busy, labelled }: { item: ManagerItem; onOpenThread?: (id: string) => void; onDone?: () => void; onDrop?: () => void; busy?: boolean; labelled?: boolean }) {
  const open = item.threadId && onOpenThread ? () => onOpenThread(item.threadId!) : undefined;
  const todoId = item.id.startsWith("todo:") ? item.id.slice(5) : undefined;
  const actionable = !!onDone && !!onDrop && !!todoId && (item.section === "in_progress" || item.section === "next");
  const status: ThreadLinkStatus = item.section === "done" ? "done" : item.live ? "running" : "unknown";
  const details = item.detail && item.detail !== item.statusLabel && !detailRepeatsTitle(item.title, item.detail) ? item.detail : undefined;
  return <li><ThreadCardView stacked icon={null} title={item.title} status={status} statusText={item.statusLabel ?? (item.live ? "Running" : SECTION_STATUS[item.section])}
    onOpen={open} busy={busy} details={details}
    meta={<>
      <ProjectPill name={item.project?.name} color={item.project?.color} />
      <span className="thread-card-time">{item.updated}</span>
      {item.checkedByChief && <span className="commander-chip" data-muted>Checked by Master Chief</span>}
    </>}
    actions={actionable ? <TodoActions onDone={onDone!} onDrop={onDrop!} busy={busy} labelled={labelled} /> : undefined} /></li>;
}

function RecurringRow({ item }: { item: RecurringItem }) {
  return <li><ThreadCardView stacked icon={null} title={item.title} status={item.status === "attention" ? "failed" : "unknown"}
    statusText={item.status === "attention" ? "Check" : item.status === "paused" ? "Paused" : "Scheduled"} details={item.lastResult}
    meta={<>
      <ProjectPill name={item.project?.name} color={item.project?.color} />
      <span className="thread-card-time">{item.cadence}{item.status === "paused" ? "" : ` · next ${item.next}`}</span>
    </>} /></li>;
}

/**
 * To-dos whose delegated work finished but nobody confirmed (`needs_review`): the Board leaves them out of its sections and its Done rows carry no actions, so the
 * hosts list them at the very end of the Board tab, newest first, under no heading and in no count. Mark done / Dismiss / Open thread stay on the card.
 */
export function ReviewRows({ todos, actions, onOpenThread, projects, now = Date.now() }: {
  todos: readonly (Pick<Todo, "id" | "title" | "status" | "owner" | "thread" | "updated_at"> & { project?: string | null })[]; actions?: BoardActions; onOpenThread: (id: string) => void;
  /** Lets each card name its project (Master Chief); omit where the project is implied (a manager). */ projects?: readonly { id: string; name: string; color?: string }[]; now?: number;
}) {
  const [busy, setBusy] = useState<string | null>(null), [error, setError] = useState("");
  const rows = [...reviewTodos(todos)].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  if (!rows.length) return null;
  async function run(todo: { id: string; title: string }, fn: (id: string) => Promise<void>, verb: string) {
    setBusy(todo.id); setError("");
    try { await fn(todo.id); } catch (e) { setError(`Couldn't ${verb} "${todo.title}": ${e instanceof Error ? e.message : String(e)}`); } finally { setBusy(null); }
  }
  return <>
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
    <ul className="commander-list chief-rows chief-review-rows">{rows.map(t => <li key={t.id}><ThreadCardView stacked icon={null} title={t.title} statusText="Not reviewed" busy={busy === t.id}
      meta={<>{(p => <ProjectPill name={p?.name} color={p?.color} />)(projects?.find(p => p.id === t.project))}{Number.isFinite(Date.parse(t.updated_at)) && <span className="thread-card-time">{agoLabel(Date.parse(t.updated_at), now)}</span>}</>}
      onOpen={t.thread ? () => onOpenThread(t.thread!) : undefined}
      actions={actions ? <TodoActions busy={busy === t.id} labelled={actions.labelled} onDone={() => void run(t, actions.done, "mark done")} onDrop={() => void run(t, actions.drop, "dismiss")} /> : undefined} /></li>)}</ul>
  </>;
}

function Section({ label, count, children }: { label: string; count: number; children: React.ReactNode }) {
  return <section className="chief-section" aria-label={label}>
    <h3 className="chief-section-head">{label}<span>{count}</span></h3>
    <ul className="commander-list chief-rows">{children}</ul>
  </section>;
}

function AddTodo({ actions }: { actions: BoardActions }) {
  const [title, setTitle] = useState(""), [project, setProject] = useState(actions.defaultProject ?? actions.projects?.[0]?.id ?? ""), [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: FormEvent) {
    e.preventDefault();
    const text = title.trim();
    if (!text || adding) return;
    setAdding(true); setError("");
    try { await actions.add(text, actions.projects ? project || undefined : undefined); setTitle(""); }
    catch (err) { setError(`Couldn't add the to-do: ${err instanceof Error ? err.message : String(err)}`); }
    finally { setAdding(false); }
  }
  return <li className="chief-add">
    <form className="chief-add-form" onSubmit={e => void submit(e)}>
      <input aria-label="New to-do" placeholder="Add a to-do…" value={title} onChange={e => setTitle(e.target.value)} disabled={adding} />
      {actions.projects && actions.projects.length > 0 && <select aria-label="To-do project" value={project} onChange={e => setProject(e.target.value)}>{actions.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
    </form>
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
  </li>;
}

/** Side-panel Board: In progress, Next, Done (last 7 days), Recurring. Waiting/failed threads are not rows here (see the thread lists). */
export function BoardTab({ board, onOpenThread, actions }: { board: ChiefBoard; onOpenThread?: (id: string) => void; actions?: BoardActions }) {
  const [allDone, setAllDone] = useState(false), [busyId, setBusyId] = useState<string | null>(null), [error, setError] = useState("");
  const { in_progress, next, done, recurring } = board;
  if (!actions && !in_progress.length && !next.length && !done.length && !recurring.length) return <p className="commander-empty">Nothing on the board yet.</p>;
  const doneShown = allDone ? done : done.slice(0, DONE_SHOWN);
  async function act(item: ManagerItem, run: (todoId: string) => Promise<void>, verb: string) {
    setBusyId(item.id); setError("");
    try { await run(item.id.slice(5)); }
    catch (err) { setError(`Couldn't ${verb} "${item.title}": ${err instanceof Error ? err.message : String(err)}`); }
    finally { setBusyId(null); }
  }
  const row = (i: ManagerItem) => <Row key={i.id} item={i} onOpenThread={onOpenThread} busy={busyId === i.id} labelled={actions?.labelled}
    onDone={actions ? () => void act(i, actions.done, "mark done") : undefined} onDrop={actions ? () => void act(i, actions.drop, "dismiss") : undefined} />;
  return <div className="commander-stack chief-board">
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
    {in_progress.length > 0 && <Section label="In progress" count={in_progress.length}>{in_progress.map(row)}</Section>}
    {(next.length > 0 || actions) && <Section label="Next" count={next.length}>{actions && <AddTodo actions={actions} />}{next.map(row)}</Section>}
    {done.length > 0 && <Section label="Done" count={done.length}>
      {doneShown.map(i => <Row key={i.id} item={i} onOpenThread={onOpenThread} />)}
      {done.length > DONE_SHOWN && <li><button type="button" className="commander-link" onClick={() => setAllDone(v => !v)}>{allDone ? "Show fewer" : `Show all ${done.length}`}</button></li>}
    </Section>}
    {recurring.length > 0 && <Section label="Recurring" count={recurring.length}>{recurring.map(r => <RecurringRow key={r.id} item={r} />)}</Section>}
  </div>;
}
