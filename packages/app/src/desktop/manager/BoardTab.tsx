import { useState, type FormEvent } from "react";
import { Check, CircleAlert, CircleCheck, Circle, CircleDashed, Loader2, RefreshCw, X } from "lucide-react";
import type { ChiefBoard } from "./buildManagerBoard";
import type { ManagerItem, RecurringItem } from "./types";
import { ProjectPill } from "../../ProjectPill";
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
  /** Master Chief: pick the project for a new to-do. Omit for a manager (project is fixed). */
  projects?: { id: string; name: string }[];
  defaultProject?: string;
}

function Row({ item, onOpenThread, onDone, onDrop, busy }: { item: ManagerItem; onOpenThread?: (id: string) => void; onDone?: () => void; onDrop?: () => void; busy?: boolean }) {
  const open = item.threadId && onOpenThread ? () => onOpenThread(item.threadId!) : undefined;
  const todoId = item.id.startsWith("todo:") ? item.id.slice(5) : undefined;
  const actionable = !!onDone && !!onDrop && !!todoId && (item.section === "in_progress" || item.section === "next");
  const icon = item.section === "in_progress"
    ? (item.live ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <CircleDashed size={13} aria-hidden="true" />)
    : item.section === "done" ? <CircleCheck size={13} aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />;
  const showDetail = !detailRepeatsTitle(item.title, item.detail);
  return <li><div className="chief-row" data-tappable={open ? "" : undefined} data-busy={busy || undefined}>
    {actionable
      ? <button type="button" className="chief-row-icon chief-row-check" data-section={item.section} aria-label="Mark done" title="Mark done" disabled={busy}
          onClick={e => { e.stopPropagation(); onDone!(); }}>
          <span className="chief-row-check-idle">{icon}</span><Check size={13} className="chief-row-check-hover" aria-hidden="true" />
        </button>
      : <span className="chief-row-icon" data-section={item.section}>{icon}</span>}
    <span className="chief-row-main">
      {open
        ? <button type="button" className="chief-row-title chief-row-open" onClick={e => { e.stopPropagation(); open(); }} title={item.title} aria-label={`Open thread: ${item.title}`}>{item.title}</button>
        : <span className="chief-row-title" title={item.title}>{item.title}</span>}
      <span className="chief-row-meta">
        <ProjectPill name={item.project?.name} color={item.project?.color} />
        <span className="chief-row-age">{item.updated}</span>
        {showDetail && <span className="chief-row-detail" title={item.detail}>{item.detail}</span>}
        {item.checkedByChief && <span className="commander-chip" data-muted>Checked by Master Chief</span>}
      </span>
    </span>
    {actionable && <button type="button" className="chief-row-dismiss" aria-label="Dismiss" title="Dismiss" disabled={busy}
      onClick={e => { e.stopPropagation(); onDrop!(); }}><X size={12} aria-hidden="true" /></button>}
  </div></li>;
}

function RecurringRow({ item }: { item: RecurringItem }) {
  return <li><div className="chief-row" data-status={item.status}>
    <span className="chief-row-icon" data-section="recurring"><RefreshCw size={13} aria-hidden="true" /></span>
    <span className="chief-row-main">
      <span className="chief-row-title" title={item.title}>{item.title}</span>
      <span className="chief-row-meta">
        <ProjectPill name={item.project?.name} color={item.project?.color} />
        <span className="chief-row-detail">{item.cadence} · {item.status === "paused" ? "paused" : `next ${item.next}`}{item.lastResult ? ` · ${item.lastResult.replace(/^Last run: /, "last: ")}` : ""}</span>
        {item.status !== "ok" && <span className="commander-chip" data-tone={item.status === "attention" ? "danger" : "muted"} data-muted={item.status !== "attention" || undefined}>{item.status === "attention" ? "Check" : "Paused"}</span>}
      </span>
    </span>
  </div></li>;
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
  const row = (i: ManagerItem) => <Row key={i.id} item={i} onOpenThread={onOpenThread} busy={busyId === i.id}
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
