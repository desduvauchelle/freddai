import { createPortal } from "react-dom";
import { Dialog, DialogTrigger, DialogContent, DialogTitle } from "@freddai/ui/components/dialog";
import { Check, EyeOff, FolderOpen, Layers, Search } from "lucide-react";
import { isManagerProject } from "../chiefProjects";
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type Ref, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { TooltipProvider } from "@freddai/ui/components/tooltip";
import { ProjectName, ProjectPill } from "../ProjectPill";
import { ThreadRowPin } from "./ThreadRowPin";
import { Dot, labelStatus } from "./ThreadStatus";
import { DaySummaries } from "./DaySummaries";
import { VanityStats } from "./VanityStats";
import { columnsTemplate, type HomeColumns } from "./home-columns";
import { useCommander } from "./commander/useCommander";
import { ChiefProposalsProvider } from "./commander/ChiefProposals";
import { BoardsUnavailableNotice } from "../boards/BoardsUnavailableNotice";
import { useLatestFn } from "../hooks/use-latest-fn";
import { isCarriedOver, threadListStatus, type Project, type Schedule, type Session, type Workspace } from "./types";
import { ScheduleSheet } from "./ScheduleSheet";
import { cadenceSummary, lastRunSummary, relativeTime, scheduleStatus } from "./schedule-status";
import type { HomeProject, HomeViewProps } from "./HomeView";
import { BoardChips } from "../boards/BoardChips";
import { HomeBoardWidgets } from "../boards/HomeBoardWidgets";
import { boardsInHomeScope, scopedLiveBoards } from "../boards/home-boards";
import { useHomeProjectScope, useHomeWorkspaceScope } from "./home-view-options";
import {
  type StudioView, STUDIO_OFFICE_HEIGHT_MAX, STUDIO_OFFICE_HEIGHT_MIN, STUDIO_VIEWS, applyStudioQuery, clampOfficeHeight, groupStudioEntries, orderSchedules, overviewSections, scheduleLastRunFailed, radarThreads, runningCount, sourceOfGroup, useControllableStudioView, useStudioOfficeHeight,
  type StudioGroup,
} from "./studio-home";
import { PINNED_GROUP_ID } from "../mobile/dashboard-projects";
import { homeRunState, isLiveThread } from "./home-state";
import { FileDropFx } from "./FileDropFx";
import "./home.css";
import "./studio-home.css";

/** What the Home scope bar leaves in view; `projectIds` null means unscoped (everything). */
export type StudioScope = { projectIds: ReadonlySet<string> | null; workspaceId: string | null };

export type StudioHomeProps = {
  /** Experimental thread to-do card on: thread rows show a one-line status. */
  /** Nothing to show yet: loading until the first host answer, or the failure with Retry. Replaces the "No projects yet" copy, which would claim an empty account. */
  loadState?: "loading" | { error: string; onRetry: () => void };
  /** Selected dashboard view when the host owns it (with `onViewChange`); otherwise StudioHome keeps its own persisted choice. */
  view?: StudioView;
  onViewChange?: (view: StudioView) => void;
  /** Receives the Scout tab's slot element; the host moves its single Scout instance in while the tab is selected. */
  scoutSlotRef?: Ref<HTMLDivElement>;
  sessions: readonly Session[];
  /** Projects the dashboard currently loads (hidden ones are filtered here unless `showHidden`). */
  projects: readonly Project[];
  allProjects: readonly Project[];
  workspaces?: readonly Workspace[];
  now: number;
  /** `homeProjects()` rows for `projects`, including launches still sending. */
  entries: readonly HomeProject[];
  read: Record<string, number>;
  recentLimit: number;
  uppercase?: boolean;
  /** Master Chief cluster as HomeView wires it; absent where Master Chief is unavailable. */
  commanderNode: ReactNode;
  /** The dashboard task-agent / model picker . */
  modelPicker?: ReactNode;
  modelPickerSlot?: HTMLElement | null;
  /** Project whose card is under a dragged Finder file (native drop); that card plays the composer drop animation. */
  fileDropProject?: string | null;
  /** The shared Virtual Office element, or a render function that receives the Home scope so the Office shows only the scoped projects. */
  office: ReactNode | ((scope: StudioScope) => ReactNode);
  /** Dashboard view options; the menu that edits them lives in the titlebar. */
  columns: HomeColumns;
  showHidden: boolean;
  onShowHiddenChange: (show: boolean) => void;
  hiddenCount: number;
  boardsNotice?: boolean;
  /** Agent-built boards: global chips under the office, workspace chips under each workspace heading (project chips ride in the card footer via `renderTile`). */
  boards?: HomeViewProps["boards"];
  onOpenThread: (id: string) => void;
  onTogglePin?: (id: string, pinned: boolean) => void;
  /** The project card, fully wired by HomeView (menus, pins, boards, mic, show and tell); `extra` renders at its foot (CSS lifts it under the name), `headerExtra` in the name row. */
  renderTile: (entry: HomeProject, source: string | null, extra?: ReactNode, headerExtra?: ReactNode, options?: { hideManager?: boolean }) => ReactNode;
  sheet?: ReactNode;
  /** Scheduled tasks for the Overview "Scheduled" card (full schedules: next run, cadence, run history). */
  schedules?: readonly Schedule[];
  /** Renders one schedule (card, history, run now, pause, edit) inside the right-side sheet; without it rows are not clickable. */
  renderSchedule?: (schedule: Schedule, close: () => void) => ReactNode;
  /** Renders an existing thread's full conversation (transcript + composer) inline; used for the persistent Master Chief pane. */
  renderCommanderThread?: (id: string) => ReactNode;
  /** Told which thread the inline pane shows (null when none) so the host includes its transcript in the snapshot scope. */
  onWatchCommanderThread?: (id: string | null) => void;
};

const RUN_LABEL: Record<string, string> = { done: "Done", failed: "Failed", error: "Failed", errored: "Failed", uncertain: "Interrupted", interrupted: "Interrupted", skipped: "Skipped", missed: "Missed", blocked: "Blocked" };

function ScheduleRow({ schedule: s, project, now, uppercase, onOpen }: { schedule: Schedule; project?: Project; now: number; uppercase?: boolean; onOpen?: (id: string) => void }) {
  const status = scheduleStatus(s), failed = scheduleLastRunFailed(s), last = lastRunSummary(s, now);
  const next = status === "active" ? (s.next_due > 0 ? `next ${relativeTime(s.next_due, now)}` : "not scheduled") : status === "ended" ? "ended" : "paused";
  const lastText = last ? `${RUN_LABEL[last.state] ?? last.state} ${last.when}` : "No runs yet";
  return <li className="studio-row" data-schedule={s.id} data-failed={failed || undefined} data-dimmed={status !== "active" || undefined}>
    <button type="button" className="studio-row-open studio-sched" disabled={!onOpen} onClick={() => onOpen?.(s.id)} title={s.name}>
      <span className="studio-sched-dot" data-failed={failed || undefined} aria-hidden="true" />
      <span className="studio-sched-main">
        <span className="studio-row-title">{s.name}</span>
        <span className="studio-sched-meta">{cadenceSummary(s.cron)} · {next}</span>
        <span className="studio-sched-last" data-failed={failed || undefined}>{failed ? `Failed ${last?.when ?? ""}`.trim() : lastText}</span>
      </span>
      <ProjectPill name={project?.name ?? s.project} color={project?.color} uppercase={uppercase} />
    </button>
  </li>;
}

type ThreadRowProps = { thread: Session; project?: Project; readAt?: number; uppercase?: boolean; onOpen: (id: string) => void; onTogglePin?: (id: string, pinned: boolean) => void };
function ThreadRowView({ thread, project, readAt, uppercase, onOpen, onTogglePin }: ThreadRowProps) {
  const status = threadListStatus(thread, readAt === undefined ? {} : { [thread.id]: readAt });
  return <li className="studio-row" data-pinned={thread.pinned || undefined}>
    <button type="button" className="studio-row-open" onClick={() => onOpen(thread.id)} title={`${thread.title || "Untitled thread"} · ${labelStatus(status)}`}>
      <Dot status={status} /><span className="studio-row-title">{thread.title || "Untitled thread"}</span>
      <ProjectName className="studio-row-project" name={project?.name ?? thread.project} color={project?.color} uppercase={uppercase} />
    </button>
    {onTogglePin && <ThreadRowPin pinned={!!thread.pinned} onToggle={pinned => onTogglePin(thread.id, pinned)} />}
  </li>;
}
/** A snapshot push gives every thread a new object; the row only re-renders when something it shows (or its handlers) changed. Handlers take the thread id and are identity-stable (see `useLatestFn` in StudioHome). */
export const ThreadRow = memo(ThreadRowView, (a, b) => a.onOpen === b.onOpen && a.onTogglePin === b.onTogglePin && a.readAt === b.readAt && a.uppercase === b.uppercase
  && a.project?.name === b.project?.name && a.project?.color === b.project?.color
  && a.thread.id === b.thread.id && a.thread.title === b.thread.title && a.thread.project === b.thread.project && !a.thread.pinned === !b.thread.pinned
  && a.thread.status === b.thread.status && a.thread.updated === b.thread.updated && isCarriedOver(a.thread.pending) === isCarriedOver(b.thread.pending));

export function StudioHome({ loadState, view: controlledView, onViewChange, scoutSlotRef, sessions, projects, allProjects, workspaces, now, entries, read, recentLimit, uppercase, commanderNode, modelPicker, modelPickerSlot, office, columns, showHidden, onShowHiddenChange, hiddenCount, boardsNotice, boards, onOpenThread, onTogglePin, renderTile, fileDropProject, sheet, schedules, renderSchedule, renderCommanderThread, onWatchCommanderThread }: StudioHomeProps) {
  const openThread = useLatestFn(onOpenThread), togglePinFn = useLatestFn((id: string, pinned: boolean) => onTogglePin?.(id, pinned)), togglePin = onTogglePin ? togglePinFn : undefined;
  const chief = useCommander({ todos: false }), commanderThread = chief.state?.thread_id ?? null;
  const watching = !!renderCommanderThread;
  useEffect(() => {
    if (!onWatchCommanderThread || !watching) return;
    onWatchCommanderThread(commanderThread);
    return () => onWatchCommanderThread(null);
  }, [commanderThread, watching, onWatchCommanderThread]);
  const [view, setView] = useControllableStudioView(controlledView && onViewChange ? { view: controlledView, onChange: onViewChange } : undefined);
  const barRef = useRef<HTMLDivElement>(null);
  const scoutTab = view === "scout";
  // Selecting Scout lifts the bar to the top of the scroller so Scout fills the visible area.
  useEffect(() => { if (scoutTab) barRef.current?.scrollIntoView?.({ block: "start" }); }, [scoutTab]);
  const [officeHeight, setOfficeHeight] = useStudioOfficeHeight();
  const drag = useRef<{ y: number; h: number } | null>(null);
  const byId = useMemo(() => new Map(allProjects.map(p => [p.id, p])), [allProjects]);

  const [wsPref, setWsPref] = useHomeWorkspaceScope(), [projectPref, setProjectPref] = useHomeProjectScope();
  const wsFilter = wsPref || null, projectFilter = projectPref || null;
  const setWsFilter = (id: string | null) => setWsPref(id ?? ""), setProjectFilter = (id: string | null) => setProjectPref(id ?? "");
  const scoped = useMemo(() => entries.filter(e => showHidden || !e.project.dashboard_hidden), [entries, showHidden]);
  /** Every project the filter dialog can focus: the dashboard's own, then the ones hidden from it (their cards stay hidden; only the scope reaches them). */
  const choiceProjects = useMemo(() => {
    const seen = new Set<string>(), out: Project[] = [];
    for (const e of scoped) if (!e.project.dashboard_hidden && !seen.has(e.project.id)) { seen.add(e.project.id); out.push(e.project); }
    for (const p of allProjects) if (p.dashboard_hidden && p.kind !== "commander" && !isManagerProject(p) && !seen.has(p.id)) { seen.add(p.id); out.push(p); }
    for (const e of scoped) if (!seen.has(e.project.id)) { seen.add(e.project.id); out.push(e.project); }
    return out;
  }, [scoped, allProjects]);
  const wsOptions = useMemo(() => (workspaces ?? []).filter(w => choiceProjects.some(p => w.projects.includes(p.id))), [workspaces, choiceProjects]);
  const activeWs = wsOptions.find(w => w.id === wsFilter) ?? null;
  const inWs = useMemo(() => activeWs ? scoped.filter(e => activeWs.projects.includes(e.project.id)) : scoped, [scoped, activeWs]);
  const activeProject = choiceProjects.find(p => p.id === projectFilter && (!activeWs || activeWs.projects.includes(p.id)))?.id ?? null;
  // A project focused from the filter always gets its card, hidden or not; `entries` carries every project so the hidden one is there to pick.
  const visible = useMemo(() => activeProject ? entries.filter(e => e.project.id === activeProject) : inWs, [entries, inWs, activeProject]);
  const cards = useMemo(() => applyStudioQuery(visible, sessions, "", recentLimit), [visible, sessions, recentLimit]);
  // A workspace of only hidden projects falls back to its own projects.
  const allowed = useMemo(() => new Set(activeProject ? [activeProject] : visible.length || !activeWs ? visible.map(e => e.project.id) : activeWs.projects), [visible, activeProject, activeWs]);
  const groups: StudioGroup[] = useMemo(() => groupStudioEntries(cards, workspaces), [cards, workspaces]);
  const overview = useMemo(() => overviewSections(sessions, allowed, ""), [sessions, allowed]);
  const recent = useMemo(() => [
    ...radarThreads(sessions, allowed).filter(t => homeRunState(t) === "running"),
    ...overview.recent,
  ], [sessions, allowed, overview]);
  // The whole page follows the scope: Office, boards and stats get only what belongs to the chosen workspace / project.
  const scope = useMemo<StudioScope>(() => ({ projectIds: activeProject ? new Set([activeProject]) : activeWs ? new Set(activeWs.projects) : null, workspaceId: activeProject ? null : activeWs?.id ?? null }), [activeProject, activeWs]);
  // Where a widget's "Move to…" can send a board: every workspace, and every project under the workspace that lists it.
  const scopeOptions = useMemo(() => ({
    workspaces: (workspaces ?? []).map(w => ({ id: w.id, name: w.name })),
    projects: allProjects.map(p => ({ id: p.id, name: p.name, workspaceId: (workspaces ?? []).find(w => w.projects.includes(p.id))?.id })),
  }), [workspaces, allProjects]);
  const scopedBoards = useMemo(() => boards && scope.projectIds ? { ...boards, boards: boardsInHomeScope(boards.boards, scope.projectIds, scope.workspaceId) } : boards, [boards, scope]);
  const scopedSessions = useMemo(() => scope.projectIds ? sessions.filter(s => scope.projectIds!.has(s.project)) : sessions, [sessions, scope]);
  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => { drag.current = { y: e.clientY, h: officeHeight }; try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ } };
  const moveResize = (e: ReactPointerEvent<HTMLDivElement>) => { if (drag.current) setOfficeHeight(clampOfficeHeight(drag.current.h + e.clientY - drag.current.y)); };
  const endResize = () => { drag.current = null; };
  const keyResize = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 80 : 20;
    if (e.key === "ArrowDown") { e.preventDefault(); setOfficeHeight(clampOfficeHeight(officeHeight + step)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setOfficeHeight(clampOfficeHeight(officeHeight - step)); }
  };

  /** Studio cards: no workspace tag (cards sit under their workspace heading), no chat count, no per-project manager button (the general manager covers it; `hideManager` hides, the code path stays). */
  const card = (entry: HomeProject, source: string | null) => {
    return <div className="studio-card" key={entry.project.id} data-studio-project={entry.project.id} data-home-project={entry.project.id} data-file-drop={fileDropProject === entry.project.id ? "true" : undefined}>{renderTile(entry, source, undefined, undefined, { hideManager: true })}{fileDropProject === entry.project.id && <FileDropFx />}</div>;
  };
  const grid = (list: readonly HomeProject[], source: string | null) => <div className="studio-grid" data-columns={columns} style={{ gridTemplateColumns: columnsTemplate(columns) }}>{list.map(e => card(e, source))}</div>;
  const rows = (list: readonly Session[]) => <ul className="studio-feed">{list.map(t => <ThreadRow key={t.id} thread={t} project={byId.get(t.project)} readAt={read[t.id]} uppercase={uppercase} onOpen={openThread} onTogglePin={togglePin} />)}</ul>;
  const none = loadState === "loading" ? <p className="home-empty" role="status">Loading…</p>
    : loadState ? <p className="home-empty" role="alert">Couldn't load your threads: {loadState.error} <button type="button" className="home-empty-action" onClick={loadState.onRetry}>Retry</button></p>
    : <p className="home-empty">{hiddenCount > 0 && !showHidden ? <>All {hiddenCount} project{hiddenCount === 1 ? " is" : "s are"} hidden. <button type="button" className="home-empty-action" onClick={() => onShowHiddenChange(true)}>Show hidden projects.</button></> : "No projects yet. Add a project to get started."}</p>;

  const scheduled = useMemo(() => orderSchedules((schedules ?? []).filter(s => allowed.has(s.project))), [schedules, allowed]);
  const [openSchedule, setOpenSchedule] = useState<string | null>(null);
  const openScheduleRow = scheduled.find(s => s.id === openSchedule) ?? null;
  const overviewEmpty = !overview.pinned.length && !overview.running.length && !overview.recent.length && !scheduled.length && !scoped.length;
  const ovCard = (label: string, body: ReactNode, key = label) => <div className="studio-card" key={key}><section className="home-tile studio-ov-card" aria-label={label}><header><strong>{label}</strong></header>{body}</section></div>;
  const groupHead = (g: StudioGroup) => <div className="studio-group-head"><h3 className="studio-heading">{g.name}</h3></div>;
  /** Workspace boards under the workspace heading; Pinned and Other groups have no workspace, so none . */
  const groupBoards = (g: StudioGroup) => boards && g.id !== PINNED_GROUP_ID && !!g.id ? <BoardChips label={`Boards in ${g.name}`} boards={scopedLiveBoards(boards.boards, { kind: "workspace", id: g.id }, { excludePinned: !!boards.client })} onOpen={boards.onOpen} /> : null;

  const [choosing, setChoosing] = useState(false);
  const [choiceQuery, setChoiceQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const choiceInput = useRef<HTMLInputElement>(null), choiceList = useRef<HTMLDivElement>(null);
  const cq = choiceQuery.trim().toLowerCase();
  const matches = (name: string) => !cq || name.toLowerCase().includes(cq);
  const wsMatches = wsOptions.filter(w => matches(w.name));
  const projectMatches = choiceProjects.filter(p => matches(p.name));
  const showEverything = !cq || "everything".includes(cq);
  const setChoosingOpen = (open: boolean) => { if (open) { setChoiceQuery(""); setHighlight(0); } setChoosing(open); };
  const choose = (workspace: string | null, project: string | null) => {
    setWsFilter(workspace);
    setProjectFilter(project);
    setChoosing(false);
  };
  type Choice = { key: string; kind: "all" | "workspace" | "project"; label: string; current: boolean; hidden?: boolean; pick: () => void };
  const everythingRow: Choice = { key: "all", kind: "all", label: "Everything", current: !activeWs && !activeProject, pick: () => choose(null, null) };
  const workspaceRows: Choice[] = wsMatches.map(w => ({ key: `w:${w.id}`, kind: "workspace", label: w.name, current: !activeProject && activeWs?.id === w.id, pick: () => choose(w.id, null) }));
  const projectRows: Choice[] = projectMatches.map(p => ({ key: `p:${p.id}`, kind: "project", label: p.name, current: activeProject === p.id, hidden: !!p.dashboard_hidden, pick: () => choose(null, p.id) }));
  // Unfiltered, Everything leads; once searching, matching workspaces and projects outrank it.
  const choices: Choice[] = [...(showEverything && !cq ? [everythingRow] : []), ...workspaceRows, ...projectRows, ...(showEverything && cq ? [everythingRow] : [])];
  const hi = Math.min(highlight, Math.max(choices.length - 1, 0));
  useEffect(() => { if (choosing) choiceList.current?.querySelector("[data-active]")?.scrollIntoView?.({ block: "nearest" }); }, [hi, choosing, choiceQuery]);
  const onChoiceKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (choices.length) setHighlight((hi + (e.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length);
    } else if (e.key === "Enter") { e.preventDefault(); choices[hi]?.pick(); }
  };
  const choiceRow = (c: Choice, i: number) => <button key={c.key} type="button" className="studio-choice" aria-pressed={c.current} data-kind={c.kind} data-hidden={c.hidden || undefined} data-active={i === hi || undefined} tabIndex={-1} onMouseMove={() => i !== hi && setHighlight(i)} onClick={c.pick}>
    {c.kind === "workspace" ? <Layers className="studio-choice-icon" aria-hidden="true" /> : c.kind === "project" ? <FolderOpen className="studio-choice-icon" aria-hidden="true" /> : <span className="studio-choice-icon studio-choice-all" aria-hidden="true" />}
    <span className="studio-choice-name">{c.label}</span>
    {c.hidden && <span className="studio-choice-tag" aria-hidden="true"><EyeOff size={11} />Hidden</span>}
    {c.current && <Check className="studio-choice-check" aria-hidden="true" />}
  </button>;
  const controls = <div className="studio-filters" role="group" aria-label="Filter">
    <Dialog open={choosing} onOpenChange={setChoosingOpen}>
      <DialogTrigger className="studio-select" title="Filter by workspace or project">
        {activeProject ? <FolderOpen className="studio-select-icon" aria-hidden="true" /> : <Layers className="studio-select-icon" aria-hidden="true" />}
        <span className="studio-select-label">{byId.get(activeProject ?? "")?.name ?? activeWs?.name ?? "Everything"}</span>
      </DialogTrigger>
      <DialogContent className="studio-choices" showCloseButton={false} aria-describedby={undefined} onOpenAutoFocus={e => { e.preventDefault(); choiceInput.current?.focus(); }}>
        <DialogTitle className="sr-only">Filter dashboard</DialogTitle>
        <div className="studio-choices-searchrow">
          <Search size={17} aria-hidden="true" />
          <input ref={choiceInput} type="search" className="studio-choices-search" placeholder="Search workspaces and projects" aria-label="Search workspaces and projects" autoComplete="off" spellCheck={false} value={choiceQuery}
            onChange={e => { setChoiceQuery(e.target.value); setHighlight(0); }} onKeyDown={onChoiceKey} />
        </div>
        <div className="studio-choices-list" ref={choiceList}>
          {(() => { let i = 0; const row = (c: Choice) => choiceRow(c, i++);
            return <>
              {showEverything && !cq && row(everythingRow)}
              {!!workspaceRows.length && <section aria-label="Workspaces"><h3>Workspaces</h3>{workspaceRows.map(row)}</section>}
              {!!projectRows.length && <section aria-label="Projects"><h3>Projects</h3>{projectRows.map(row)}</section>}
              {showEverything && !!cq && row(everythingRow)}
            </>; })()}
          {!choices.length && <p className="studio-choices-empty">No matches</p>}
        </div>
      </DialogContent>
    </Dialog>
    {modelPicker && <div className="dashboard-launch-controls studio-model-picker" role="group" aria-label="Dashboard task agent">{modelPicker}</div>}
  </div>;
  const panel = (name: string, list: readonly Session[]) => <section className="studio-radar" aria-label={name}>
    <div className="studio-panel-head"><span>{name}</span><span className="studio-panel-note">{list.length}</span></div>
    {list.length ? rows(list) : <p className="studio-radar-empty">No {name.toLowerCase()}.</p>}
  </section>;
  return <TooltipProvider><section className="home-view studio-home" aria-label="Home" data-layout="studio">

    {modelPickerSlot ? createPortal(controls, modelPickerSlot) : modelPickerSlot === undefined && controls}
    <div className="studio-split">
      <aside className="studio-left" aria-label="Master Chief">
        {commanderNode ?? <p className="home-empty">Master Chief is unavailable here.</p>}
        {commanderThread && renderCommanderThread && <div className="studio-chief-thread" data-studio-chief-thread><ChiefProposalsProvider threadId={commanderThread} proposals={chief.proposals} threads={sessions} projects={allProjects ?? projects} name={chief.state?.project.name ?? "Master Chief"} onOpenThread={onOpenThread} refresh={chief.refresh}>{renderCommanderThread(commanderThread)}</ChiefProposalsProvider></div>}
        {!commanderThread && renderCommanderThread && !chief.loaded && <p className="studio-chief-loading" role="status">Loading Master Chief…</p>}
      </aside>
      <div className="studio-right" data-scout={scoutTab || undefined}>
        <div className="studio-top" style={{ "--studio-office-h": `${officeHeight}px` } as CSSProperties}>
          <section className="studio-office" aria-label="Virtual Office">
            <div className="studio-office-body">{typeof office === "function" ? office(scope) : office}</div>
            <div className="studio-office-resize" role="separator" aria-orientation="horizontal" aria-label="Resize Virtual Office" aria-valuemin={STUDIO_OFFICE_HEIGHT_MIN} aria-valuemax={STUDIO_OFFICE_HEIGHT_MAX} aria-valuenow={officeHeight} tabIndex={0}
              onPointerDown={startResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize} onKeyDown={keyResize} />
          </section>
          {panel("Recent threads", recent)}
        </div>
        <HomeBoardWidgets columns={columns} boards={scopedBoards} onOpenThread={onOpenThread} scopeOptions={scopeOptions} />

        {boards && <div className="studio-boards"><BoardChips label="Global boards" boards={scopedLiveBoards(boards.boards, "global", { excludePinned: !!boards.client })} onOpen={boards.onOpen} onShowAll={boards.boards.length ? () => boards.onOpenHub() : undefined} showAllAs="icon" /></div>}

        <div className="studio-bar" ref={barRef}>
          <div className="studio-switcher" role="radiogroup" aria-label="Dashboard view">
            {STUDIO_VIEWS.map(v => <button key={v.id} type="button" role="radio" aria-checked={view === v.id} data-active={view === v.id || undefined} onClick={() => setView(v.id)}>{v.label}</button>)}
          </div>
        </div>

        {scoutTab ? <div className="studio-scout"><div className="scout-pane-slot" ref={scoutSlotRef} role="region" aria-label="Scout pane" /></div>
          : view === "overview" ? (overviewEmpty ? none : <div className="studio-grid studio-overview" data-columns={columns} style={{ gridTemplateColumns: columnsTemplate(columns) }}>
          {overview.pinned.length > 0 && ovCard("Pinned / following through", rows(overview.pinned))}
          {overview.running.length > 0 && ovCard("Running now", rows(overview.running))}
          {overview.recent.length > 0 && ovCard("Recent", rows(overview.recent))}
          {ovCard("Scheduled", scheduled.length
            ? <ul className="studio-feed">{scheduled.map(s => <ScheduleRow key={s.id} schedule={s} project={byId.get(s.project)} now={now} uppercase={uppercase} onOpen={renderSchedule ? setOpenSchedule : undefined} />)}</ul>
            : <p className="studio-ov-empty">No scheduled tasks</p>)}
        </div>)
          : !cards.length ? none
          : <div className="studio-groups" data-view={view}>{groups.map(g => <section key={g.id || "other"} className="studio-group" aria-label={g.name ?? "Projects"}>
            {g.name && groupHead(g)}{groupBoards(g)}{grid(g.entries, sourceOfGroup(g.id))}</section>)}</div>}

        {boardsNotice && !scoutTab && <div className="home-boards"><BoardsUnavailableNotice /></div>}

        {!scoutTab && <section className="studio-strip" aria-label="Stats and summaries">
          <div className="studio-stats" aria-label="Stats"><VanityStats sessions={[...scopedSessions]} now={now} /></div>
          <DaySummaries variant="studio" now={new Date(now)} onOpenThread={onOpenThread} />
        </section>}
      </div>
    </div>
    {sheet}
    {openScheduleRow && renderSchedule && <ScheduleSheet key={openScheduleRow.id} name={openScheduleRow.name} onClose={() => setOpenSchedule(null)}>{renderSchedule(openScheduleRow, () => setOpenSchedule(null))}</ScheduleSheet>}
  </section></TooltipProvider>;
}
