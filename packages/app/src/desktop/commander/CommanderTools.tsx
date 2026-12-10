import { SubThreads, type SubThread } from "./SubThreads";
import { ProjectThreads, projectThreadList } from "./ProjectThreads";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, CircleAlert, Plus, Trash2, X } from "lucide-react";
import type { Project, Schedule } from "../types";
import { commanderApi, type NoteSummary, type Proposal, type Todo } from "./api";
import type { CommanderData } from "./useCommander";
import { ProposalCard, WaitingCard, useWaitingContext } from "./WaitingCard";
import type { WaitingThread } from "./describeWaiting";
import { MemoryTab, msg, useLoad } from "./CommanderMemory";
import { ProceduresTab } from "./CommanderProcedures";
import { CommanderSettings } from "./CommanderSettings";
import { CommanderProfile } from "./CommanderProfile";
import { COMMANDER_SCOPE, scopeProjectId, type ChiefScope } from "./scope";
import { BoardTab, type BoardActions } from "../manager/BoardTab";
import { ActivityTab } from "../manager/ActivityTab";
import { buildChiefBoard, type ManagerThread } from "../manager/buildManagerBoard";

export type ToolsTab = "settings" | "threads" | "waiting" | "board" | "activity" | "notes" | "memory" | "procedures" | "schedules" | "connections";
/** `commanderOnly` tabs are hidden for a project manager. "waiting" keeps its id; it is shown as "Needs you". */
const TABS: { id: ToolsTab; label: string; commanderOnly?: boolean }[] = [
  { id: "waiting", label: "Needs you" }, { id: "board", label: "Board" }, { id: "activity", label: "Activity" }, { id: "threads", label: "Threads" },
  { id: "settings", label: "Settings", commanderOnly: true },
  { id: "notes", label: "Notes" },
  { id: "memory", label: "Memory", commanderOnly: true }, { id: "procedures", label: "Procedures", commanderOnly: true },
  { id: "schedules", label: "Schedules" }, { id: "connections", label: "Connections", commanderOnly: true },
];
export const toolsTabsFor = (scope: ChiefScope) => TABS.filter(t => scope.kind === "commander" || !t.commanderOnly);
export const pendingProposals = (proposals: readonly Proposal[]) => proposals.filter(p => p.status === "pending");
export { reviewTodos, groupReviewTodos, type ReviewGroup } from "./reviewGroups";
import { groupReviewTodos, reviewTodos } from "./reviewGroups";

/** Groups open work by project, in the order the projects are given; unknown/none go last under "No project". */
export function groupTodos(todos: readonly Todo[], projects: readonly Project[]) {
  const groups: { key: string; name: string; color?: string; todos: Todo[] }[] = [];
  for (const p of projects) {
    const mine = todos.filter(t => t.project === p.id);
    if (mine.length) groups.push({ key: p.id, name: p.name, color: p.color, todos: mine });
  }
  const known = new Set(projects.map(p => p.id)), rest = todos.filter(t => !t.project || !known.has(t.project));
  if (rest.length) groups.push({ key: "none", name: "No project", todos: rest });
  return groups;
}

export function WaitingTab({ data, projects, allThreads = [], commanderName = "Master Chief", onOpenThread, onReplyToThread, scopeProject }: {
  data: CommanderData; projects: Project[]; allThreads?: readonly WaitingThread[]; commanderName?: string; onOpenThread: (id: string) => void;
  /** Sends an answer into a thread; without it to-do cards show no answer controls. */
  onReplyToThread?: (threadId: string, text: string) => Promise<void>;
  /** A manager's id: its to-dos and proposals are answered in the manager's own store. */ scopeProject?: string;
}) {
  const [decided, setDecided] = useState<Record<string, Proposal>>({});
  const pend = pendingProposals(data.proposals), review = groupReviewTodos(data.todos, data.proposals);
  const ctx = useWaitingContext(allThreads, projects, data.todos, commanderName, data.proposals);
  const settled = Object.values(decided).filter(d => !pend.some(p => p.id === d.id));
  const count = pend.length + review.length;
  if (!count && !settled.length) return <p className="commander-empty">Nothing is waiting on you.</p>;
  return <div className="commander-stack">
    <p className="commander-wintro">{count === 0 ? "Nothing else needs a decision from you." : `${count} ${count === 1 ? "thing needs" : "things need"} a decision from you.`}</p>
    {pend.map(p => <ProposalCard key={p.id} proposal={p} decided={decided[p.id]} ctx={ctx} onOpenThread={onOpenThread} scopeProject={scopeProject}
      onDecided={r => { setDecided(d => ({ ...d, [r.id]: r })); void data.refresh(); }} />)}
    {review.map(g => <WaitingCard key={g.key} item={{ type: "todo", todo: g.primary }} merged={g.merged} ctx={ctx} onOpenThread={onOpenThread} onReplyToThread={onReplyToThread} scopeProject={scopeProject} onChanged={() => void data.refresh()} />)}
    {settled.map(p => <ProposalCard key={p.id} proposal={p} decided={p} ctx={ctx} onDecided={() => {}} onOpenThread={onOpenThread} />)}
  </div>;
}

function NotesTab({ project }: { project?: string }) {
  const notes = useLoad<NoteSummary[]>(() => commanderApi.notes(project), []);
  const [name, setName] = useState<string | null>(null), [body, setBody] = useState(""), [fresh, setFresh] = useState(""), [isNew, setIsNew] = useState(false), [error, setError] = useState(""), [busy, setBusy] = useState(false), [saved, setSaved] = useState(false), [confirming, setConfirming] = useState(false);
  async function open(n: string) {
    setError(""); setSaved(false); setConfirming(false);
    try { const r = await commanderApi.noteRead(n, project); setIsNew(false); setName(r.name); setBody(r.body); } catch (e) { setError(`Couldn't open note: ${msg(e)}`); }
  }
  async function save() {
    const target = name ?? fresh.trim().replace(/[^\w\- ]+/g, "").replace(/\s+/g, "-").toLowerCase();
    if (!target) { setError("Give the note a name first."); return; }
    setBusy(true); setError("");
    try { const r = await commanderApi.noteWrite(target, body, project); setName(r.name); setIsNew(false); setSaved(true); await notes.reload(); }
    catch (e) { setError(`Couldn't save note: ${msg(e)}`); } finally { setBusy(false); }
  }
  async function remove(n: string) {
    setBusy(true); setError("");
    try { await commanderApi.noteDelete(n, project); setName(null); setBody(""); setFresh(""); setIsNew(false); setSaved(false); setConfirming(false); await notes.reload(); }
    catch (e) { console.error("[commander] note delete failed", n, e); setError(`Couldn't delete note: ${msg(e)}`); setConfirming(false); } finally { setBusy(false); }
  }
  async function askDelete(n: string) { if (n !== name) await open(n); setConfirming(true); }
  const editing = name !== null || isNew;
  return <div className="commander-notes">
    <ul className="commander-list" aria-label="Notes">
      <li><button type="button" className="commander-btn" data-variant="ghost" onClick={() => { setName(null); setBody(""); setFresh(""); setIsNew(true); setSaved(false); }}><Plus size={13} aria-hidden="true" />New note</button></li>
      {notes.value.map(n => <li key={n.name} className="commander-note-row"><button type="button" className="commander-note-item" aria-current={n.name === name} onClick={() => void open(n.name)}><strong>{n.title || n.name}</strong><small>{n.preview}</small></button><button type="button" className="commander-icon-btn commander-note-delete" aria-label="Delete note" title="Delete note" disabled={busy} onClick={() => void askDelete(n.name)}><Trash2 size={14} aria-hidden="true" /></button></li>)}
    </ul>
    {(error || notes.error) && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error || notes.error}</p>}
    {editing && <div className="commander-editor">
      {name === null && <input aria-label="Note name" placeholder="Note name" value={fresh} onChange={e => setFresh(e.target.value)} />}
      <textarea aria-label="Note (markdown)" rows={12} value={body} onChange={e => { setBody(e.target.value); setSaved(false); }} spellCheck />
      <div className="commander-card-actions">
        <button type="button" className="commander-btn" data-variant="yes" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save note"}</button>
        {name !== null && !confirming && <button type="button" className="commander-btn" disabled={busy} onClick={() => setConfirming(true)}>Delete</button>}
        {name !== null && confirming && <span className="commander-note-confirm" role="group" aria-label="Confirm delete">
          <span className="commander-muted">Delete this note?</span>
          <button type="button" className="commander-btn" data-variant="no" disabled={busy} onClick={() => void remove(name)}>{busy ? "Deleting…" : "Delete"}</button>
          <button type="button" className="commander-btn" data-variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
        </span>}
        {saved && <span role="status" className="commander-muted">Saved</span>}
      </div>
    </div>}
  </div>;
}

function SchedulesTab({ schedules, projectId, who = "Master Chief", onManage }: { schedules: Schedule[]; projectId?: string; who?: string; onManage?: () => void }) {
  const mine = schedules.filter(s => s.project === projectId);
  return <div className="commander-stack">
    {!mine.length && <p className="commander-empty">No recurring tasks for {who} yet.</p>}
    <ul className="commander-list">{mine.map(s => <li key={s.id}><strong>{s.name}</strong> <small className="commander-muted">{s.enabled ? `Next ${new Date(s.next_due).toLocaleString()}` : "Paused"}</small></li>)}</ul>
    {onManage && <button type="button" className="commander-btn" data-variant="ghost" onClick={onManage}>Manage schedules<ArrowUpRight size={12} aria-hidden="true" /></button>}
  </div>;
}

export function CommanderTools({ data, projects, schedules = [], threads = [], allThreads, commanderName, commanderId, scope = COMMANDER_SCOPE, initialTab = "waiting", docked = false, tabRequest = 0, onTabChange, onOpenThread, onReplyToThread, onManageSchedules, renderSchedules, onClose }: {
  data: CommanderData; projects: Project[]; schedules?: Schedule[]; threads?: readonly SubThread[];
  /** Every session (unfiltered); the Waiting tab looks threads up here. Defaults to `threads`. */
  allThreads?: readonly (WaitingThread & Partial<ManagerThread>)[]; commanderName?: string; commanderId?: string; initialTab?: ToolsTab;
  /** Master Chief (default) or one project's manager; managers hide the global-only tabs. */ scope?: ChiefScope;
  /** Docked beside the chat (non-modal) rather than overlaying it. */
  docked?: boolean; /** Bumped when the host asks for `initialTab` while the panel is already open. */ tabRequest?: number; onTabChange?: (tab: ToolsTab) => void;
  onOpenThread: (id: string) => void; onManageSchedules?: () => void;
  /** Sends an answer into a thread from a "Needs you" card. */
  onReplyToThread?: (threadId: string, text: string) => Promise<void>;
  /** A project manager manages its project's schedules in place (cards, edit form, New schedule) instead of jumping to Settings. */
  renderSchedules?: (projectId: string) => ReactNode; onClose: () => void;
}) {
  const [tab, setTab] = useState<ToolsTab>(initialTab), [profile, setProfile] = useState(false), [profileDirty, setProfileDirty] = useState(false);
  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; return; } setTab(initialTab); }, [tabRequest]); // eslint-disable-line react-hooks/exhaustive-deps
  const tabs = useRef<HTMLDivElement>(null);
  useEffect(() => { tabs.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ inline: "nearest", block: "nearest" }); }, [tab]);
  const waiting = pendingProposals(data.proposals).length + groupReviewTodos(data.todos, data.proposals).length;
  const manager = scope.kind === "manager", scopeProject = scopeProjectId(scope);
  const visibleTabs = toolsTabsFor(scope), activeTab = visibleTabs.some(t => t.id === tab) ? tab : "waiting";
  const boardProjects = useMemo(() => manager ? [{ id: scope.projectId, name: scope.projectName, color: scope.projectColor ?? "" }] : projects.filter(p => !p.kind), [manager, scope, projects]);
  const board = useMemo(() => buildChiefBoard({
    projects: boardProjects, now: Date.now(), tagProjects: !manager, schedules, todos: data.todos,
    threads: (allThreads ?? threads) as readonly ManagerThread[] as ManagerThread[],
  }), [boardProjects, manager, schedules, data.todos, allThreads, threads]);
  const boardActions = useMemo<BoardActions>(() => {
    const save = async (patch: Parameters<typeof commanderApi.todoSave>[0]) => { await (scopeProject ? commanderApi.todoSave(patch, scopeProject) : commanderApi.todoSave(patch)); await data.refresh(); };
    return {
      done: id => save({ id, status: "done", completion_basis: "user_confirmed" }),
      drop: id => save({ id, status: "dropped" }),
      add: (title, project) => save({ title, project: manager ? scope.projectId : project || null, owner: "me", status: "open" }),
      projects: manager ? undefined : projects.map(p => ({ id: p.id, name: p.name })),
      defaultProject: manager ? undefined : commanderId ?? projects[0]?.id,
    };
  }, [data, scopeProject, manager, scope, projects, commanderId]);
  return <section className="commander-tools" data-docked={docked || undefined} role={docked ? "complementary" : "dialog"} aria-label={manager ? "Manager tools" : `${commanderName || "Master Chief"} tools`} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
    <header>
      <div role="tablist" aria-label={manager ? "Manager tools" : `${commanderName || "Master Chief"} tools`} ref={tabs}>
        {visibleTabs.map(t => <button key={t.id} type="button" role="tab" id={`cmd-tab-${t.id}`} aria-selected={activeTab === t.id} aria-controls="cmd-tabpanel" onClick={() => { setTab(t.id); onTabChange?.(t.id); }}>
          {t.label}{t.id === "waiting" && waiting > 0 && <b aria-label={`${waiting} waiting`}>{waiting}</b>}</button>)}
      </div>
      <button type="button" className="commander-icon-btn" aria-label="Close tools" onClick={onClose}><X size={16} aria-hidden="true" /></button>
    </header>
    {profile ? <div className="commander-tools-body">
      <button type="button" className="commander-link" onClick={() => { if (!profileDirty || window.confirm("Discard unsaved changes?")) { setProfile(false); setProfileDirty(false); } }}>Back to tools</button>
      <CommanderProfile onSaved={() => void data.refresh()} onDirtyChange={setProfileDirty} />
    </div> : <>
    <div id="cmd-tabpanel" role="tabpanel" aria-labelledby={`cmd-tab-${activeTab}`} className="commander-tools-body">
      {activeTab === "settings" && <CommanderSettings projects={projects} />}
      {activeTab === "waiting" && <WaitingTab data={data} projects={projects} scopeProject={scopeProject} allThreads={allThreads ?? threads} commanderName={commanderName} onOpenThread={onOpenThread} onReplyToThread={onReplyToThread} />}
      {activeTab === "board" && <BoardTab board={board} onOpenThread={onOpenThread} actions={boardActions} />}
      {activeTab === "activity" && <ActivityTab entries={data.activity} error={data.activityError} threads={allThreads ?? threads} projects={projects} todos={data.todos} />}
      {activeTab === "threads" && (manager
        ? <ProjectThreads threads={projectThreadList((allThreads ?? threads) as readonly SubThread[], threads, scope.projectId)} projectName={scope.projectName} onOpenThread={onOpenThread} />
        : <SubThreads threads={threads} projects={projects} onOpenThread={onOpenThread} />)}
      {activeTab === "notes" && <NotesTab project={scopeProject} />}
      {activeTab === "memory" && <MemoryTab />}
      {activeTab === "procedures" && <ProceduresTab />}
      {activeTab === "schedules" && (manager && renderSchedules ? renderSchedules(scope.projectId) : <SchedulesTab schedules={schedules} projectId={manager ? scope.projectId : commanderId} who={manager ? scope.projectName : commanderName || "Master Chief"} onManage={manager ? undefined : onManageSchedules} />)}
      {activeTab === "connections" && <p className="commander-empty">Coming soon.</p>}
    </div>
    {!manager && <footer className="commander-tools-foot"><button type="button" className="commander-link commander-quiet" onClick={() => setProfile(true)}>Personality &amp; memory</button></footer>}
    </>}
  </section>;
}
