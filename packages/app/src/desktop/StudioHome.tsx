import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { TooltipProvider } from "@freddai/ui/components/tooltip";
import { ProjectPill } from "../ProjectPill";
import { ThreadRowPin } from "./ThreadRowPin";
import { Dot, labelStatus } from "./ThreadStatus";
import { DaySummaries } from "./DaySummaries";
import { VanityStats } from "./VanityStats";
import { columnsTemplate, type HomeColumns } from "./home-columns";
import { useCommander } from "./commander/useCommander";
import { BoardsUnavailableNotice } from "../boards/BoardsUnavailableNotice";
import { threadListStatus, type Project, type Schedule, type Session, type Workspace } from "./types";
import { ScheduleSheet } from "./ScheduleSheet";
import { cadenceSummary, lastRunSummary, relativeTime, scheduleStatus } from "./schedule-status";
import type { HomeProject, HomeViewProps } from "./HomeView";
import { BoardChips } from "../boards/BoardChips";
import { HomeBoardWidgets } from "../boards/HomeBoardWidgets";
import { scopedLiveBoards } from "../boards/home-boards";
import {
  STUDIO_OFFICE_HEIGHT_MAX, STUDIO_OFFICE_HEIGHT_MIN, STUDIO_PROJECT_PILL_MAX, STUDIO_VIEWS, applyStudioQuery, clampOfficeHeight, groupStudioEntries, orderSchedules, overviewSections, scheduleLastRunFailed, radarThreads, runningCount, sourceOfGroup, useStudioOfficeHeight, useStudioView,
  type StudioGroup,
} from "./studio-home";
import { PINNED_GROUP_ID } from "../mobile/dashboard-projects";
import { homeRunState, isLiveThread } from "./home-state";
import { FileDropFx } from "./FileDropFx";
import "./home.css";
import "./studio-home.css";

export type StudioHomeProps = {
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
  /** Master Chief cluster exactly as the classic dashboard renders it; absent where Master Chief is unavailable. */
  commanderNode: ReactNode;
  /** The dashboard task-agent / model picker (same one Classic shows by its Projects title). */
  modelPicker?: ReactNode;
  /** Project whose card is under a dragged Finder file (native drop); that card plays the composer drop animation. */
  fileDropProject?: string | null;
  /** The shared Virtual Office element. */
  office: ReactNode;
  /** Dashboard view options; the menu that edits them lives in the titlebar. */
  columns: HomeColumns;
  showHidden: boolean;
  onShowHiddenChange: (show: boolean) => void;
  hiddenCount: number;
  boardsNotice?: boolean;
  /** Agent-built boards, same shape as the classic dashboard: global chips under the office, workspace chips under each workspace heading (project chips ride in the card footer via `renderTile`). */
  boards?: HomeViewProps["boards"];
  onOpenThread: (id: string) => void;
  onTogglePin?: (id: string, pinned: boolean) => void;
  /** The classic card, fully wired by HomeView (menus, pins, boards, mic, show and tell); `extra` renders at its foot (CSS lifts it under the name), `headerExtra` in the name row. */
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

function ThreadRow({ thread, project, read, uppercase, onOpen, onTogglePin }: { thread: Session; project?: Project; read: Record<string, number>; uppercase?: boolean; onOpen: (id: string) => void; onTogglePin?: (id: string, pinned: boolean) => void }) {
  const status = threadListStatus(thread, read);
  return <li className="studio-row">
    <button type="button" className="studio-row-open" onClick={() => onOpen(thread.id)} title={`${thread.title || "Untitled thread"} · ${labelStatus(status)}`}>
      <Dot status={status} /><span className="studio-row-title">{thread.title || "Untitled thread"}</span>
      <ProjectPill name={project?.name ?? thread.project} color={project?.color} uppercase={uppercase} />
    </button>
    {onTogglePin && <ThreadRowPin pinned={!!thread.pinned} onToggle={pinned => onTogglePin(thread.id, pinned)} />}
  </li>;
}

export function StudioHome({ sessions, projects, allProjects, workspaces, now, entries, read, recentLimit, uppercase, commanderNode, modelPicker, office, columns, showHidden, onShowHiddenChange, hiddenCount, boardsNotice, boards, onOpenThread, onTogglePin, renderTile, fileDropProject, sheet, schedules, renderSchedule, renderCommanderThread, onWatchCommanderThread }: StudioHomeProps) {
  const chief = useCommander({ todos: false }), commanderThread = chief.state?.thread_id ?? null;
  const watching = !!renderCommanderThread;
  useEffect(() => {
    if (!onWatchCommanderThread || !watching) return;
    onWatchCommanderThread(commanderThread);
    return () => onWatchCommanderThread(null);
  }, [commanderThread, watching, onWatchCommanderThread]);
  const [view, setView] = useStudioView();
  const [officeHeight, setOfficeHeight] = useStudioOfficeHeight();
  const drag = useRef<{ y: number; h: number } | null>(null);
  const byId = useMemo(() => new Map(allProjects.map(p => [p.id, p])), [allProjects]);

  const [wsFilter, setWsFilter] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const scoped = useMemo(() => entries.filter(e => showHidden || !e.project.dashboard_hidden), [entries, showHidden]);
  const wsOptions = useMemo(() => (workspaces ?? []).filter(w => scoped.some(e => w.projects.includes(e.project.id))), [workspaces, scoped]);
  const activeWs = wsOptions.find(w => w.id === wsFilter) ?? null;
  const inWs = useMemo(() => activeWs ? scoped.filter(e => activeWs.projects.includes(e.project.id)) : scoped, [scoped, activeWs]);
  const activeProject = inWs.find(e => e.project.id === projectFilter)?.project.id ?? null;
  const visible = useMemo(() => activeProject ? inWs.filter(e => e.project.id === activeProject) : inWs, [inWs, activeProject]);
  const cards = useMemo(() => applyStudioQuery(visible, sessions, "", recentLimit), [visible, sessions, recentLimit]);
  const allowed = useMemo(() => new Set(visible.map(e => e.project.id)), [visible]);
  const groups: StudioGroup[] = useMemo(() => groupStudioEntries(cards, workspaces), [cards, workspaces]);
  const overview = useMemo(() => overviewSections(sessions, allowed, ""), [sessions, allowed]);
  const radar = useMemo(() => radarThreads(sessions, allowed), [sessions, allowed]);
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
  const grid = (list: readonly HomeProject[], source: (id: string) => string | null) => <div className="studio-grid" data-columns={columns} style={{ gridTemplateColumns: columnsTemplate(columns) }}>{list.map(e => card(e, source(e.project.id)))}</div>;
  const rows = (list: readonly Session[]) => <ul className="studio-feed">{list.map(t => <ThreadRow key={t.id} thread={t} project={byId.get(t.project)} read={read} uppercase={uppercase} onOpen={onOpenThread} onTogglePin={onTogglePin} />)}</ul>;
  const none = <p className="home-empty">{hiddenCount > 0 && !showHidden ? <>All {hiddenCount} project{hiddenCount === 1 ? " is" : "s are"} hidden. <button type="button" className="home-empty-action" onClick={() => onShowHiddenChange(true)}>Show hidden projects.</button></> : "No projects yet. Add a project to get started."}</p>;

  const projectOfCard = new Map(groups.flatMap(g => g.entries.map(e => [e.project.id, sourceOfGroup(g.id)] as const)));
  const scheduled = useMemo(() => orderSchedules((schedules ?? []).filter(s => allowed.has(s.project))), [schedules, allowed]);
  const [openSchedule, setOpenSchedule] = useState<string | null>(null);
  const openScheduleRow = scheduled.find(s => s.id === openSchedule) ?? null;
  const overviewEmpty = !overview.pinned.length && !overview.running.length && !overview.recent.length && !scheduled.length && !entries.length;
  const ovCard = (label: string, body: ReactNode, key = label) => <div className="studio-card" key={key}><section className="home-tile studio-ov-card" aria-label={label}><header><strong>{label}</strong></header>{body}</section></div>;
  const groupHead = (g: StudioGroup) => <div className="studio-group-head"><h3 className="studio-heading">{g.name}</h3></div>;
  /** Workspace boards under the workspace heading; Pinned and Other groups have no workspace, so none (same rule as Classic). */
  const groupBoards = (g: StudioGroup) => boards && g.id !== PINNED_GROUP_ID && !!g.id ? <BoardChips label={`Boards in ${g.name}`} boards={scopedLiveBoards(boards.boards, { kind: "workspace", id: g.id })} onOpen={boards.onOpen} /> : null;

  return <TooltipProvider><section className="home-view studio-home" aria-label="Home" data-layout="studio">

    <div className="studio-split">
      <aside className="studio-left" aria-label="Master Chief">
        {commanderNode ?? <p className="home-empty">Master Chief is unavailable here.</p>}
        {commanderThread && renderCommanderThread && <div className="studio-chief-thread" data-studio-chief-thread>{renderCommanderThread(commanderThread)}</div>}
        {!commanderThread && renderCommanderThread && !chief.loaded && <p className="studio-chief-loading" role="status">Loading Master Chief…</p>}
      </aside>
      <div className="studio-right">
        <div className="studio-top" style={{ "--studio-office-h": `${officeHeight}px` } as CSSProperties}>
          <section className="studio-office" aria-label="Virtual Office">
            <div className="studio-office-body">{office}</div>
            <div className="studio-office-resize" role="separator" aria-orientation="horizontal" aria-label="Resize Virtual Office" aria-valuemin={STUDIO_OFFICE_HEIGHT_MIN} aria-valuemax={STUDIO_OFFICE_HEIGHT_MAX} aria-valuenow={officeHeight} tabIndex={0}
              onPointerDown={startResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize} onKeyDown={keyResize} />
          </section>
          <section className="studio-radar" aria-label="Pinned and running">
            <div className="studio-panel-head"><span>Overview · Pinned &amp; running</span><span className="studio-panel-note">{radar.length} thread{radar.length === 1 ? "" : "s"}</span></div>
            {radar.length ? rows(radar) : <p className="studio-radar-empty">Nothing pinned or running.</p>}
          </section>
        </div>

        <HomeBoardWidgets boards={boards} projects={allProjects} workspaces={workspaces} onOpenThread={onOpenThread} />

        {boards && <div className="studio-boards"><BoardChips label="Global boards" boards={scopedLiveBoards(boards.boards, "global")} onOpen={boards.onOpen} onShowAll={boards.boards.length ? () => boards.onOpenHub() : undefined} showAllAs="icon" /></div>}

        <div className="studio-bar">
          <div className="studio-switcher" role="radiogroup" aria-label="Dashboard view">
            {STUDIO_VIEWS.map(v => <button key={v.id} type="button" role="radio" aria-checked={view === v.id} data-active={view === v.id || undefined} onClick={() => setView(v.id)}>{v.label}</button>)}
          </div>
          <div className="studio-filters" role="group" aria-label="Filter">
            <select className="studio-select" aria-label="Filter by workspace" value={activeWs?.id ?? ""} onChange={e => { setWsFilter(e.target.value || null); setProjectFilter(null); }}>
              <option value="">All workspaces</option>
              {wsOptions.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
            {inWs.length > STUDIO_PROJECT_PILL_MAX
              ? <select className="studio-select studio-project-filter" aria-label="Filter by project" value={activeProject ?? ""} onChange={e => setProjectFilter(e.target.value || null)}>
                <option value="">All projects</option>
                {inWs.map(e => <option key={e.project.id} value={e.project.id}>{e.project.name}</option>)}
              </select>
              : <div className="studio-pills" role="group" aria-label="Filter by project">
                <button type="button" className="studio-pill" aria-pressed={!activeProject} data-active={!activeProject || undefined} onClick={() => setProjectFilter(null)}>All projects</button>
                {inWs.map(e => <button key={e.project.id} type="button" className="studio-pill" aria-pressed={activeProject === e.project.id} data-active={activeProject === e.project.id || undefined} onClick={() => setProjectFilter(activeProject === e.project.id ? null : e.project.id)}>
                  <span className="studio-pill-dot" style={e.project.color ? { background: e.project.color } : undefined} aria-hidden="true" />{e.project.name}</button>)}
              </div>}
            {modelPicker && <div className="dashboard-launch-controls studio-model-picker" role="group" aria-label="Dashboard task agent">{modelPicker}</div>}
          </div>
        </div>

        {view === "overview" ? (overviewEmpty ? none : <div className="studio-grid studio-overview" data-columns={columns} style={{ gridTemplateColumns: columnsTemplate(columns) }}>
          {overview.pinned.length > 0 && ovCard("Pinned / following through", rows(overview.pinned))}
          {overview.running.length > 0 && ovCard("Running now", rows(overview.running))}
          {overview.recent.length > 0 && ovCard("Recent", rows(overview.recent))}
          {ovCard("Scheduled", scheduled.length
            ? <ul className="studio-feed">{scheduled.map(s => <ScheduleRow key={s.id} schedule={s} project={byId.get(s.project)} now={now} uppercase={uppercase} onOpen={renderSchedule ? setOpenSchedule : undefined} />)}</ul>
            : <p className="studio-ov-empty">No scheduled tasks</p>)}
        </div>)
          : !cards.length ? none
          : <div className="studio-groups" data-view={view}>{groups.map(g => <section key={g.id || "other"} className="studio-group" aria-label={g.name ?? "Projects"}>
            {g.name && groupHead(g)}{groupBoards(g)}{grid(g.entries, id => projectOfCard.get(id) ?? null)}</section>)}</div>}

        {boardsNotice && <div className="home-boards"><BoardsUnavailableNotice /></div>}

        <section className="studio-strip" aria-label="Stats and summaries">
          <div className="studio-stats" aria-label="Stats"><VanityStats sessions={[...sessions]} now={now} /></div>
          <DaySummaries variant="studio" now={new Date(now)} />
        </section>
      </div>
    </div>
    {sheet}
    {openScheduleRow && renderSchedule && <ScheduleSheet key={openScheduleRow.id} name={openScheduleRow.name} onClose={() => setOpenSchedule(null)}>{renderSchedule(openScheduleRow, () => setOpenSchedule(null))}</ScheduleSheet>}
  </section></TooltipProvider>;
}
