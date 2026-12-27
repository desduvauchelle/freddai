import { orderHomeRecent } from '../desktop/home-state';
import { VanityStats } from "../desktop/VanityStats";
import { Eye, EyeOff } from 'lucide-react';
import { type HomeScope, parseScope, resolveScope, scopeHomeSnapshot, scopeOptions, scopeProjectGroups, serializeScope, useHomeScope } from './home-scope';
import { ProjectThreadList } from './ProjectThreadList';
import { orderProjectThreads } from '../projectThreads';
import { ComposerAgentPicker } from '../desktop/ComposerAgentPicker';
import { ProjectWorkspaceActions, removeFromWorkspaceRequest } from "../desktop/ProjectWorkspaceActions";
import { ProjectTile } from "../desktop/ProjectTile";
import { dashboardAssistantFor, dashboardControlKey, recentThreads } from './native-dashboard';
import { dashboardProjectGroups, orderDashboardProjects, PINNED_GROUP_ID } from './dashboard-projects';
import { companionStatusRead, listableSnapshot } from "./companion";
import { useCallback, useEffect, useRef, useState } from 'react';
import { OfficeOrder } from '../office/OfficeOrder';
import { OfficeSwitch } from '../officeShared';
import { DaySummaries } from '../desktop/DaySummaries';
import { defaultSelection, type AgentSelection } from '../desktop/agent-selection';
import { DashboardMic } from './DashboardMic';
import { CommanderCluster } from './commander/CommanderCluster';
import './commander/commander-mobile.css';
import { useCommanderData } from './commander/useCommanderData';
import { formatProjectName } from '../projectName';
import type { CompanionClient, CompanionProject, CompanionSnapshot } from './companion';
import { Button } from '@freddai/ui/components/button';
import { labelStatus } from '../desktop/ThreadStatus';
import { threadListStatus } from '../desktop/types';
import { assistantLabel } from './native-home';
import { companionThreadFaded, nativeRunState, pendingThreads } from './native-threads';
import type { Outgoing } from './outbox';
import { scopedLiveBoards } from '../boards/home-boards';
import { BoardChips } from '../boards/BoardChips';
import { BoardsUnavailableNotice } from '../boards/BoardsUnavailableNotice';
import type { BoardMeta } from '../boards/boards-api';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@freddai/ui/components/sheet';

/** localStorage key for the phone dashboard's "Master Chief | Overview" choice. */
export const DASHBOARD_VIEW_KEY = 'freddai.dashboard.mobileView';
export type DashboardView = 'chief' | 'overview';
function readDashboardView(): DashboardView {
  try { return localStorage.getItem(DASHBOARD_VIEW_KEY) === 'chief' ? 'chief' : 'overview'; } catch { return 'overview'; }
}

type Props = {
  justCompleted?: ReadonlyMap<string, number>;
  showHiddenProjects?: boolean;
  /** Which workspace/project the whole page shows; the dashboard keeps and saves its own choice when the owner does not control it. */
  scope?: HomeScope; onScopeChange?: (scope: HomeScope) => void;
  /** Recent-thread rows per project card (0 to 10); 3 when omitted. */
  threadsPerProject?: number;
  onShowHiddenProjects?: (show: boolean) => void;
  onMoveProjectWorkspace?: (project: string, source: string | null, target: string | null) => void;
  onSetProjectHidden?: (project: string, hidden: boolean) => void;
  onSetProjectPinned?: (project: string, pinned: boolean) => void;
  /** Messages still being delivered as new threads; shown as pending rows under their project. */
  outbox?: Outgoing[];
  nativeCards?: boolean;
  /** When set, the owner shows the project's threads (one shared sheet state machine); otherwise this component's own Sheet is used. */
  onProject?: (project: string) => void;
  nativeContent?: boolean;
  onOfficeHeightChange?: (height: number) => void;
  onOfficeExpandedChange?: (expanded: boolean) => void;
  read?: Record<string, number>;
  client?: CompanionClient; onDictation?: (project: string, text: string, assistant?: string) => void;
  snapshot: CompanionSnapshot; connected: boolean; onOpen: (id: string) => void;
  onNew: (project: string, assistant?: string) => void; now?: number;
  globalAssistant?: string; onGlobalAssistantChange?: (assistant: string) => void;
  assistantSelections?: Record<string, string>;
  onAssistantChange?: (project: string, assistant: string) => void;
  controls?: Record<string, { selection: AgentSelection }>;
  onSelectionChange?: (key: string, selection: AgentSelection) => void;
  /** All boards (undefined = Boards unavailable). Global ones show between the Office and the project list, workspace ones under their heading, project ones in the card footer (the native iPhone/iPad home draws the same itself). */
  boards?: readonly BoardMeta[]; boardsError?: string; /** The Mac is an older build that does not know Boards (shows a notice where the global strip would be). */ boardsUnavailable?: boolean; onOpenBoard?: (id: string) => void;
  /** Opens the Boards hub, optionally filtered to one workspace or project. */
  onShowBoards?: (filter?: { kind: 'workspace' | 'project'; id: string }) => void;
  /** Master Chief: opens its screen, and sends a quick message to it. Both required for the cluster to show. */
  onOpenCommander?: () => void; onSendCommander?: (text: string) => Promise<void>;
};

/** "Master Chief | Overview" switch pinned at the top of the phone dashboard. Reuses the Master Chief tab styling. */
function DashboardViewSwitch({ view, onChange }: { view: DashboardView; onChange: (view: DashboardView) => void }) {
  return <div className="companion-commander-tabs companion-dashboard-switch" role="tablist" aria-label="Dashboard view">
    {(['chief', 'overview'] as const).map(v => <button key={v} type="button" role="tab" aria-selected={view === v} data-view={v} onClick={() => onChange(v)}>{v === 'chief' ? 'Master Chief' : 'Overview'}</button>)}
  </div>;
}

function ProjectCard({ project, snapshot, now, onProject, source, ...props }: Props & { project: CompanionProject; source: string | null; now: number; onProject: () => void }) {
  const threads = snapshot.threads.filter(t => t.project === project.id && !['archived', 'deleted'].includes(t.status));
  const pending = pendingThreads(project.id, props.outbox ?? [], new Set(snapshot.threads.map(t => t.id)), props.connected, now);
  const projectBoards = props.boards ? scopedLiveBoards(props.boards, { kind: 'project', id: project.id }) : [];
  return <ProjectTile removeFromWorkspace={props.onMoveProjectWorkspace && !project.dashboard_pinned ? removeFromWorkspaceRequest(project, source, snapshot.workspaces ?? [], () => props.onMoveProjectWorkspace!(project.id, source, null)) : undefined} workspaceActions={props.onMoveProjectWorkspace && !project.dashboard_pinned ? (menu => <ProjectWorkspaceActions menu={menu} workspaces={snapshot.workspaces ?? []} source={source} onMove={target => props.onMoveProjectWorkspace!(project.id, source, target)} />) : undefined} onSetPinned={props.onSetProjectPinned ? pinned => props.onSetProjectPinned!(project.id, pinned) : undefined} onSetHidden={props.onSetProjectHidden ? hidden => props.onSetProjectHidden!(project.id, hidden) : undefined} openLabel={`Open project ${project.name}`} project={project} uppercase={snapshot.threadList?.projectNameUppercase} hasThreads={threads.length > 0}
    recent={[...pending.map(t => ({ id: t.id, title: t.title, status: t.status as ReturnType<typeof threadListStatus> })),
      ...orderHomeRecent(threads).map(t => ({ id: t.id, title: t.title, status: threadListStatus(t, companionStatusRead(snapshot, props.read ?? {})) }))].slice(0, props.threadsPerProject ?? 3)}
    onOpen={onProject} onOpenThread={props.onOpen}
    actions={<ProjectActions {...props} compact project={project} snapshot={snapshot} />}>
    <BoardChips variant="footer" label={`Boards in ${project.name}`} boards={projectBoards} onOpen={id => props.onOpenBoard?.(id)} onShowAll={() => props.onShowBoards?.({ kind: 'project', id: project.id })} />
  </ProjectTile>;
}

function ProjectActions({ project, connected, client, onNew, onDictation,
  assistantSelections, controls, onSelectionChange, compact = false }: Props & { project: CompanionProject; compact?: boolean }) {
  const assistant = project.assistants?.find(a => a.id === assistantSelections?.[project.id])
    ?? project.assistants?.find(a => a.id === project.resolvedAssistant) ?? project.assistants?.[0];
  const disabled = !project.canStart || (!!project.assistants && !assistant) || !connected;
  return <div className="companion-project-actions">
    <Button variant={compact ? "ghost" : "default"} disabled={disabled} onClick={() => onNew(project.id, assistant?.id)} aria-label={`New thread in ${project.name}`}><span aria-hidden={compact || undefined}>{compact ? '+' : 'New thread'}</span></Button>
    <div className="companion-project-controls">
      {client && onDictation && <DashboardMic client={client} project={project.name} disabled={!connected || disabled} onText={text => onDictation(project.id, text, assistant?.id)} />}
    </div>
  </div>;
}

function ProjectPanel(props: Props & { project: CompanionProject }) {
  const { project, snapshot, onOpen, read = {}, connected, onNew, now, justCompleted } = props;
  return <><ProjectActions {...props} />
    <ProjectThreadList justCompleted={justCompleted} project={project.id} snapshot={snapshot} read={read} connected={connected} now={now} onOpen={onOpen} onNew={() => onNew(project.id)} />
  </>;
}

/** Overview uses the same privacy-limited snapshot as the companion's thread menu. */
export function CompanionDashboard(props: Props) {
  const { connected, onOpen, client, now = Date.now() } = props;
  const [ownScope, setOwnScope] = useHomeScope();
  const requestedScope = props.scope ?? ownScope;
  const setScope = props.onScopeChange ?? setOwnScope;
  /** What the scope menu may name: the projects the page lists (no Master Chief or managers, hidden ones only when shown). */
  const scopable = props.snapshot.projects.filter(p => !p.kind && (props.showHiddenProjects || !p.dashboard_hidden));
  const scope = resolveScope(requestedScope, scopable, props.snapshot.workspaces);
  /** Master Chief, the model picker and the project list in the picker stay global; everything else on the page follows the scope. */
  const everything = props.snapshot;
  const snapshot = scopeHomeSnapshot(everything, scope, scopable);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = root.current;
    if (!props.nativeContent || !host || typeof ResizeObserver === 'undefined') return;
    // The native shell sizes the web view to the Office card it reports. The card element is replaced when the Office
    // version (Classic / Campus) is switched or the Office remounts, so follow whichever card is currently in the DOM;
    // observing a detached card leaves the native slot at its stale height and crops the scene.
    let card: Element | null = null;
    const report = () => {
      // A retained dashboard is hidden during the sheet; keep its last visible size.
      const height = card ? Math.ceil(card.getBoundingClientRect().height) : 0;
      if (height > 0) props.onOfficeHeightChange?.(height);
    };
    const resize = new ResizeObserver(report);
    const bind = () => {
      const next = host.querySelector('.office-mini, .office7-mini, .office-creative-mini');
      if (next === card) return;
      if (card) resize.unobserve(card);
      card = next;
      if (card) { resize.observe(card); report(); }
    };
    const mutations = new MutationObserver(bind);
    mutations.observe(host, { childList: true, subtree: true });
    bind();
    return () => { mutations.disconnect(); resize.disconnect(); };
  }, [props.nativeContent, props.onOfficeHeightChange, connected]);
  const [openProject, setOpenProject] = useState<string | null>(null);
  const [localGlobalAssistant, setLocalGlobalAssistant] = useState('');
  const globalAssistant = props.globalAssistant ?? localGlobalAssistant;
  const [globalSelections, setGlobalSelections] = useState<Record<string, AgentSelection>>({});
  const assistants = [...new Map(everything.projects.flatMap(p => p.assistants ?? []).map(a => [a.id, a])).values()];
  const selections = Object.fromEntries(everything.projects.map(p => [p.id,
    dashboardAssistantFor(p, globalAssistant)?.id ?? '']));
  const controlProject = everything.projects.find(p => p.kind !== 'commander' && (!globalAssistant || p.assistants?.some(a => a.id === globalAssistant)));
  const controlAssistant = controlProject ? dashboardAssistantFor(controlProject, globalAssistant) : undefined;
  const controlProvider = controlAssistant?.provider ?? controlProject?.provider;
  const controlKey = controlProject ? dashboardControlKey(controlProject, globalAssistant) : '';
  // The app's stored choice is the source; the local copy only serves a dashboard rendered without one.
  const globalSelection = props.controls?.[controlKey]?.selection ?? globalSelections[globalAssistant] ?? defaultSelection;
  const loadDashboardModels = useCallback(() => client!.models!({ project: controlProject!.id, assistant: controlAssistant?.id }), [client, controlProject?.id, controlAssistant?.id]);
  const activeProject = snapshot.projects.find(p => p.id === openProject);
  const commanderProject = everything.projects.find(p => p.kind === 'commander');
  const recent = props.nativeContent ? [] : recentThreads(listableSnapshot(snapshot), props.read ?? {});
  const showCommander = !props.nativeCards && !!commanderProject && !!client?.commander && !!props.onOpenCommander && !!props.onSendCommander;
  const commander = useCommanderData(client, showCommander && connected);
  const [storedView, setStoredView] = useState<DashboardView>(readDashboardView);
  const chooseView = (next: DashboardView) => { setStoredView(next); try { localStorage.setItem(DASHBOARD_VIEW_KEY, next); } catch { /* storage unavailable: the choice lasts for this session */ } };
  // Without a Master Chief there is nothing to switch to, so the dashboard stays the plain overview.
  const view: DashboardView = showCommander ? storedView : 'overview';
  const chiefView = view === 'chief';
  const chiefName = commanderProject ? formatProjectName(commanderProject.name, snapshot.threadList?.projectNameUppercase) : '';
  const scopeChoices = scopeOptions(scopable, everything.workspaces);
  const topBar = !props.nativeCards && <div className="dashboard-project-toolbar companion-dashboard-topbar" role="toolbar" aria-label="Dashboard filters">
    <label className="companion-dashboard-scope"><span className="sr-only">Show</span>
      <select aria-label="Scope" value={serializeScope(scope)} onChange={e => setScope(parseScope(e.target.value))}>
        {scopeChoices.filter(o => o.kind === 'all').map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
        {scopeChoices.some(o => o.kind === 'workspace') && <optgroup label="Workspaces">{scopeChoices.filter(o => o.kind === 'workspace').map(o => <option key={o.id} value={o.id}>{o.label}</option>)}</optgroup>}
        {scopeProjectGroups(scopeChoices).map(g => <optgroup key={g.heading} label={g.heading}>{g.options.map(o => <option key={o.id} value={o.id}>{formatProjectName(o.label, snapshot.threadList?.projectNameUppercase)}</option>)}</optgroup>)}
      </select>
    </label>
    <Button variant="ghost" size="icon" aria-label={props.showHiddenProjects ? 'Hide hidden projects' : 'Show hidden projects'} title={props.showHiddenProjects ? 'Hide hidden projects' : 'Show hidden projects'} aria-pressed={!!props.showHiddenProjects} onClick={() => props.onShowHiddenProjects?.(!props.showHiddenProjects)}>{props.showHiddenProjects ? <EyeOff size={16}/> : <Eye size={16}/>}</Button>
    <div className="dashboard-launch-controls" role="group" aria-label="Dashboard task agent">
      {!!assistants.length && <ComposerAgentPicker displayLabel={controlAssistant ? assistantLabel(controlAssistant) : undefined} agent={globalAssistant} disabled={!connected}
        options={[{ id: '', label: 'Automatic' }, ...assistants.map(a => ({ id: a.id, label: assistantLabel(a), provider: a.provider, color: a.color }))]}
        onAgentChange={(value, model) => {
          setGlobalSelections(old => ({ ...old, [value]: { model, effort: "default" } }));
          setLocalGlobalAssistant(value); props.onGlobalAssistantChange?.(value);
          for (const project of everything.projects) {
            const assistant = project.assistants?.find(a => a.id === value);
            props.onSelectionChange?.(dashboardControlKey(project, value), { model, effort: "default" });
            props.onAssistantChange?.(project.id, assistant?.id ?? project.resolvedAssistant ?? project.assistants?.[0]?.id ?? '');
          }
        }} provider={controlProvider} modelConfiguration={snapshot.modelConfiguration} native={!!client?.models} loadModels={client?.models ? loadDashboardModels : undefined}
        value={globalSelection} onChange={selection => {
          setGlobalSelections(old => ({ ...old, [globalAssistant]: selection }));
          for (const project of everything.projects) {
            const assistant = project.assistants?.find(a => a.id === selections[project.id]);
            if ((assistant?.provider ?? project.provider) === controlProvider) props.onSelectionChange?.(`new:${project.id}:${assistant?.id || ''}:${controlProvider}`, selection);
          }
        }} />}
    </div>
  </div>;
  if (showCommander && chiefView) return <div ref={root} className="companion-dashboard" data-native-content={props.nativeContent || undefined} data-dashboard-view="chief">
    <DashboardViewSwitch view={view} onChange={chooseView} />
    <CommanderCluster client={client!} name={commanderProject!.name} status={commander.state ? { ...commander.state.status, needs_you: 0 } : null} error={commander.error} connected={connected}
      onOpen={props.onOpenCommander!} onSend={props.onSendCommander!} />
    <Button className="companion-chief-open" disabled={!connected} onClick={props.onOpenCommander}>Chat with {chiefName || 'Master Chief'}</Button>
    {!connected && <p>Connect to your Mac to talk to {chiefName || 'Master Chief'}.</p>}
  </div>;
  return <div ref={root} className="companion-dashboard" data-native-content={props.nativeContent || undefined} data-dashboard-view={showCommander ? 'overview' : undefined}>
    {showCommander && <DashboardViewSwitch view={view} onChange={chooseView} />}
    {topBar}
    <OfficeSwitch projectNameUppercase={snapshot.threadList?.projectNameUppercase} onOpenCommander={props.onOpenCommander} renderTaskControls={client ? (projectId, onListening) => {
      const project = snapshot.projects.find(p => p.id === projectId)!;
      const assistant = project.assistants?.find(a => a.id === selections[projectId]) ?? project.assistants?.[0];
      const controlKey = `new:${projectId}:${assistant?.id || ''}:${assistant?.provider || project.provider || ''}`;
      const selection = props.controls?.[controlKey]?.selection ?? defaultSelection;
      return <OfficeOrder key={projectId} disabled={!connected || !project.canStart || (!!project.assistants && !assistant)}
        onSend={(prompt, requestId) => client.start({ project: projectId, assistant: assistant?.id, prompt, requestId,
          options: { model: selection.model.trim() || null, effort: selection.effort === 'default' ? null : selection.effort, speed: selection.speed === 'fast' ? 'fast' : null, permission_mode: 'bypass', update_agent_controls: true } })}
        renderMic={(onText, disabled) => <DashboardMic client={client} project={project.name} disabled={!connected || disabled} onText={onText} onListening={onListening} />} />;
    } : undefined} variant="mini" flat={props.nativeContent || undefined} onExpand={() => props.onOfficeExpandedChange?.(true)} onClose={() => props.onOfficeExpandedChange?.(false)} now={now} onOpenThread={onOpen}
      projects={snapshot.projects.map(p => ({ ...p, path: '', policy: 'inherit', account: null, last: null }))}
      workspaces={snapshot.workspaces}
      sessions={snapshot.threads.map(t => ({ ...t, account: '', provider_id: null, pending: t.pending ?? null }))}
      schedules={snapshot.schedules}
      queuedThreadIds={new Set(snapshot.threads.filter(t => t.queued > 0).map(t => t.id))} />
    {!props.nativeContent && (recent.length > 0 || snapshot.threads.some(t => t.pinned)) && <div className="dashboard-thread-panels">
      {[recent, recentThreads(listableSnapshot(snapshot), props.read ?? {}, true)].map((items, i) =>
        <section key={i} aria-label={i ? "Pinned conversations" : "Recent conversations"}>
          <h3>{i ? "Pinned" : "Recent"}</h3>
          {items.map(t => <button key={t.id} className="companion-row" onClick={() => onOpen(t.id)}><span><strong>{t.status === 'running' && '● '}{t.title}</strong><small>{t.projectName}{t.status === 'waiting' ? ' · Waiting' : ''}</small></span></button>)}
          {!items.length && <small>{i ? "No pinned threads" : "No recent threads"}</small>}
        </section>)}
    </div>}
    {!props.nativeCards && props.boardsUnavailable && !props.boards && <BoardsUnavailableNotice />}
    {!props.nativeCards && props.boardsError && <p className="board-inline-error" role="alert">Could not load boards: {props.boardsError}</p>}
    {!props.nativeCards && props.boards && <BoardChips variant="strip" label="Global boards" boards={scopedLiveBoards(props.boards, 'global')} onOpen={id => props.onOpenBoard?.(id)}
      onShowAll={props.onShowBoards && props.boards.some(p => !p.archived) ? () => props.onShowBoards!() : undefined} />}
    {!props.nativeCards && <>
    {!connected && <p>Connect to your Mac to refresh project activity.</p>}
    {dashboardProjectGroups({ ...snapshot, projects: orderDashboardProjects(snapshot.projects, snapshot.threads.filter(t => t.status !== 'archived'), snapshot.threadList?.projectOrder).filter(p => props.showHiddenProjects || !p.dashboard_hidden) }).map(group => <section key={group.id} aria-label={group.name ?? undefined}>
      {group.name && <h3 className="companion-workspace-heading">{group.name}</h3>}
      {group.id && group.id !== PINNED_GROUP_ID && props.boards && <BoardChips variant="strip" label={`Boards in ${group.name}`} boards={scopedLiveBoards(props.boards, { kind: 'workspace', id: group.id })} onOpen={id => props.onOpenBoard?.(id)} />}
      <div className="companion-project-grid">{group.projects.map(project => <ProjectCard source={group.id === PINNED_GROUP_ID ? null : group.id || null} key={project.id} {...props} assistantSelections={selections} project={project} now={now} onProject={() => props.onProject ? props.onProject(project.id) : setOpenProject(project.id)} />)}</div>
    </section>)}
    <Sheet open={!!activeProject} onOpenChange={open => { if (!open) setOpenProject(null); }}>
      <SheetContent className="companion-project-panel">
        <SheetHeader><SheetTitle>{formatProjectName(activeProject?.name, snapshot.threadList?.projectNameUppercase)}</SheetTitle><SheetDescription>Project threads and new tasks</SheetDescription></SheetHeader>
        {activeProject && <ProjectPanel {...props} assistantSelections={selections} project={activeProject}
          onOpen={id => { setOpenProject(null); onOpen(id); }} onNew={(id, assistant) => { setOpenProject(null); props.onNew(id, assistant); }} />}
      </SheetContent>
    </Sheet>
    </>}
    {!props.nativeContent && client?.stats && connected && <section className="companion-native-stats" aria-label="Stats"><VanityStats sessions={snapshot.threads} now={now} client={client.stats} /></section>}
    {!props.nativeContent && client?.summaries && connected && <section aria-label="Daily summaries"><h2>Daily summaries</h2><DaySummaries client={client.summaries} onOpenThread={onOpen} /></section>}
    {!props.nativeCards && !everything.projects.length && <p>Your projects will appear when your Mac is connected.</p>}
  </div>;
}
