import { ProactiveReviewCards } from "../../conversation/ProactiveReviewCards";
import { delegatedThreadsOf } from "../../commanderThreads";
import type { Session } from "../types";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleAlert, Settings, Wrench, X } from "lucide-react";
import { Dormouse } from "../Dormouse";
import { MASCOT_PRIORITY } from "../mascot-state";
import type { Project, Schedule } from "../types";
import { ProposalCard, useWaitingContext } from "./WaitingCard";
import { commanderApi, type Proposal } from "./api";
import { ManagerAvatar } from "../../avatar/ManagerAvatar";
import { ManagerAvatarPicker } from "../../avatar/ManagerAvatarPicker";
import { ManagerAvatarContext } from "../../avatar/ManagerAvatarContext";
import { AWAY_MS, awayCards, awayGap, recordVisit, type AwayCard } from "./away";
import { CommanderTools, pendingProposals, groupReviewTodos, type ToolsTab } from "./CommanderTools";
import { statusText } from "./CommanderCluster";
import { CommanderTrailingContext } from "./TrailingContext";
import { DecisionNotesContext } from "../../conversation/decisions";
import { decisionNotesOf } from "./decisionNotes";
import { ManagerObjectiveLine } from "./ManagerObjective";
import { ProjectObjective } from "./ProjectObjective";
import { useCommander } from "./useCommander";
import { COMMANDER_SCOPE, scopeProjectId, type ChiefScope } from "./scope";
import "./commander.css";

const TOOLS_KEY = "freddai.commander.tools";
/** A project manager keeps its own panel state so it never clobbers the Master Chief tab. */
const toolsKey = (scope: ChiefScope) => scope.kind === "manager" ? `${TOOLS_KEY}.manager` : TOOLS_KEY;
export const STARTER_PROMPTS = ["Give me a status of this project", "What needs me right now?", "Set up a weekly dependency and vulnerability check"];
/** The Master Chief view needs at least this much width for the tools panel to dock beside the chat; narrower it overlays. */
export const DOCK_MIN_WIDTH = 900;
const TAB_IDS: ToolsTab[] = ["settings", "threads", "waiting", "board", "activity", "notes", "memory", "procedures", "schedules", "connections"];
type ToolsState = { open: boolean; tab: ToolsTab; n: number };
function readTools(scope: ChiefScope = COMMANDER_SCOPE): ToolsState {
  try {
    const v = JSON.parse(localStorage.getItem(toolsKey(scope)) ?? "null") as { open?: unknown; tab?: unknown } | null;
    if (v && typeof v === "object") return { open: v.open !== false, tab: v.tab === "todos" ? "board" : TAB_IDS.includes(v.tab as ToolsTab) ? v.tab as ToolsTab : "waiting", n: 0 };
  } catch (e) { console.error("[commander] couldn't read tools panel state", e); }
  return { open: true, tab: "waiting", n: 0 };
}

/** What the host's first-message composer gets: the "Starting…" lock and a launcher that goes through the same one-at-a-time path as the chips. */
export type FirstComposerApi = { starting: boolean; send: (text: string, extra?: unknown) => Promise<void> };

/** First-run chat area for a manager with no thread yet: the objective (or a prompt to set one), starter prompts, and the host's real composer. Sending is the caller's job. */
export function FirstRun({ name, projectId, objective, onObjectiveSaved, onSend, starting = false, composer }: {
  name: string; projectId?: string; objective?: string | null; onObjectiveSaved?: () => void | Promise<void>;
  onSend?: (text: string) => void; starting?: boolean; composer?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const text = objective?.trim() ?? "";
  const canEdit = !!projectId;
  const send = (raw: string) => { const v = raw.trim(); if (!v || !onSend || starting) return; onSend(v); };
  return <div className="chief-first">
    {text || !canEdit
      ? <>
        <p>This is {name}'s manager. Tell it what to keep track of.</p>
        {text && <p className="chief-first-objective-text" title={text}>{text}</p>}
        {text && <p className="chief-first-note">Tone and profile come from Master Chief</p>}
        {canEdit && (editing
          ? <div className="chief-first-objective"><ProjectObjective projectId={projectId} objective={objective} onSaved={async () => { await onObjectiveSaved?.(); setEditing(false); }} /></div>
          : <button type="button" className="chief-objective-set" onClick={() => setEditing(true)}>Edit objective</button>)}
      </>
      : <>
        <p><strong>What should I be doing for {name}?</strong></p>
        <p className="chief-first-note">Set my objective so I know what to track.</p>
        <div className="chief-first-objective"><ProjectObjective projectId={projectId} objective={objective} onSaved={onObjectiveSaved} /></div>
      </>}
    <div className="chief-starters" role="group" aria-label="Suggestions">
      {STARTER_PROMPTS.map(p => <button key={p} type="button" className="chief-starter" disabled={!onSend || starting} onClick={() => send(p)}>{p}</button>)}
    </div>
    {starting && <p className="chief-first-status" role="status">Starting…</p>}
    {composer}
  </div>;
}

export function CommanderView({ projects, schedules = [], threads = [], scope = COMMANDER_SCOPE, allProjects, managedProject, onProjectChanged, renderConversation, onSelectThread, onOpenThread, onReplyToThread, onNewThread, onManageSchedules, renderSchedules, onFirstMessage, renderFirstComposer }: {
  projects: Project[]; schedules?: Schedule[]; threads?: Session[];
  /** Every project including hidden manager projects: used to attribute delegated threads to the chief that started them. Defaults to `projects`. */
  allProjects?: Project[];
  /** Master Chief (default) or one project's manager. */
  scope?: ChiefScope;
  /** A manager's managed project (carries its `objective`). */
  managedProject?: Project;
  /** Called after the managed project's objective was saved, so the host can reload its projects. */
  onProjectChanged?: () => void | Promise<void>;
  /** Existing conversation (transcript + composer) for the commander thread; null when it is not ready/selected. */
  renderConversation: (threadId: string) => ReactNode;
  /** Asks the host to select the commander thread so `renderConversation` can render it. */
  onSelectThread: (threadId: string) => void;
  onOpenThread: (id: string) => void;
  /** Sends an answer into any thread from a "Needs you" to-do card. */
  onReplyToThread?: (threadId: string, text: string) => Promise<void>;
  /** Existing new-thread launch path. */
  onNewThread: (projectId: string) => void;
  onManageSchedules?: () => void;
  /** Manager scope: renders the project's schedules (cards + edit form) inside the Schedules tab. */
  renderSchedules?: (projectId: string) => ReactNode;
  /** Manager first run (no thread yet): called with the text of a tapped starter prompt or the typed first message. The caller launches the thread. */
  onFirstMessage?: (text: string, extra?: unknown) => void | Promise<void>;
  /** Manager first run: the host's real composer. It sends through `send` so the "Starting…" lock and one-launch-at-a-time rule still apply. */
  renderFirstComposer?: (api: FirstComposerApi) => ReactNode;
}) {
  const manager = scope.kind === "manager";
  const [rawTools, setTools] = useState<ToolsState>(() => readTools(scope));
  // Chat first: until the user opens or closes the panel themselves (now or in an earlier visit) it is open only while docked beside the chat, never as an overlay.
  const [toolsAsked, setToolsAsked] = useState(false), [hadStoredTools] = useState(() => { try { return typeof JSON.parse(localStorage.getItem(toolsKey(scope)) ?? "null")?.open === "boolean"; } catch { return false; } });
  const [starting, setStarting] = useState(false), startingRef = useRef(false);
  const toolsMounted = useRef(false);
  const viewRef = useRef<HTMLElement>(null), [docked, setDocked] = useState(false);
  const data = useCommander({ scope, activity: rawTools.open && rawTools.tab === "activity" });
  const { state: rawState, proposals, todos, error } = data;
  // A manager's own conversation waiting on a permission or question needs the user too; the host's count only has proposals and review todos, so adding these does not double count.
  const pendingOwn = manager && rawState ? threads.filter(t => t.project === rawState.project.id && !!t.pending && !t.archived && !t.deleted_at && !["archived", "deleted"].includes(t.status)).length : 0;
  const state = rawState && pendingOwn ? { ...rawState, status: { ...rawState.status, needs_you: rawState.status.needs_you + pendingOwn } } : rawState;
  const explicitTools = toolsAsked || hadStoredTools;
  const tools: ToolsState = { ...rawTools, open: explicitTools ? rawTools.open : docked };
  const choose = (f: (t: ToolsState) => ToolsState) => { setToolsAsked(true); setTools(f); };
  const name = manager ? scope.projectName : state?.project.name ?? "Master Chief";
  const threadId = state?.thread_id ?? null;
  useLayoutEffect(() => {
    const el = viewRef.current;
    if (!el) return;
    const measure = () => setDocked(el.getBoundingClientRect().width >= DOCK_MIN_WIDTH);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (!toolsMounted.current) { toolsMounted.current = true; return; } // the default is not a user choice: do not persist it
    try { localStorage.setItem(toolsKey(scope), JSON.stringify({ ...(explicitTools ? { open: rawTools.open } : {}), tab: rawTools.tab })); }
    catch (e) { console.error("[commander] couldn't save tools panel state", e); }
  }, [rawTools.open, rawTools.tab, explicitTools]); // eslint-disable-line react-hooks/exhaustive-deps
  /** First message: one launch at a time; the form shows "Starting…" until the host's launch settles and the thread is fetched. */
  const startFirst = (text: string, extra?: unknown): Promise<void> => {
    if (startingRef.current || !onFirstMessage) return Promise.resolve();
    startingRef.current = true; setStarting(true);
    return (async () => { try { if (extra === undefined) await onFirstMessage(text); else await onFirstMessage(text, extra); } catch (e) { console.error("[commander] first message failed", e); throw e; } finally { await data.refresh(); startingRef.current = false; setStarting(false); } })();
  };
  const [decided, setDecided] = useState<Record<string, Proposal>>({});

  const [away, setAway] = useState<{ gap: number; since: number } | null>(null), [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const now = Date.now(), gap = recordVisit(now);
    if (gap !== null && gap > AWAY_MS) setAway({ gap, since: now - gap });
    return () => { recordVisit(); };
  }, []);
  useEffect(() => { if (threadId) onSelectThread(threadId); }, [threadId]); // eslint-disable-line react-hooks/exhaustive-deps
  const pending = pendingProposals(proposals);
  const waitingCount = pending.length + groupReviewTodos(todos, proposals).length;
  const panelShowsWaiting = tools.open && tools.tab === "waiting";
  // Answered proposals leave the pinned tray at once; they live on as compact lines in the conversation (persisted: they come from the stored proposals, so a reload shows them too).
  const trayCards = panelShowsWaiting ? [] : pending.filter(p => !decided[p.id]);
  const decisionNotes = useMemo(() => decisionNotesOf([...proposals.filter(p => p.status !== "pending"), ...Object.values(decided)], threadId), [proposals, decided, threadId]);
  const waitingCtx = useWaitingContext(threads, projects, todos, name);
  const cards = away && !dismissed ? awayCards(todos, proposals, projects, away.since) : [];

  // Each chief lists only its own project's threads and the threads started from its own conversation.
  const toolThreads = delegatedThreadsOf(threads, allProjects ?? projects, state?.project.id).filter(t => t.id !== threadId && !(t as { archived?: boolean }).archived);
  const tray = <>{!manager && <ProactiveReviewCards review={state?.proactive_review} act={commanderApi.reviewAction}
    refresh={data.refresh} onOpenThread={onOpenThread} />}{trayCards.length > 0 ? <div className="commander-approvals" aria-label="Waiting on you">
    {trayCards.map(p => <ProposalCard key={p.id} proposal={p} ctx={waitingCtx} scopeProject={scopeProjectId(scope)}
      onDecided={r => { setDecided(d => ({ ...d, [r.id]: r })); void data.refresh(); }} onOpenThread={onOpenThread} />)}
  </div> : null}</>;

  function followCard(card: AwayCard) {
    setDismissed(true);
    if (card.thread) onOpenThread(card.thread); else choose(t => ({ open: true, tab: card.tab ?? "waiting", n: t.n + 1 }));
  }

  return <section className="commander-view" aria-label={manager ? `${name} manager` : name} ref={viewRef} data-docked={docked || undefined}>
    <div className="commander-main">
    <header className="commander-header">
      <div className="commander-header-center">
        <div className="commander-header-avatar" data-needs={(state?.status.needs_you ?? 0) > 0}>
          {manager
            ? (managedProject
              ? <ManagerAvatarPicker avatar={managedProject.manager_avatar} name={scope.projectName} color={scope.projectColor} size={60} state={(state?.status.running ?? 0) > 0 ? "think" : "idle"}
                  save={async next => { await commanderApi.managerAvatarSet(managedProject.id, next.style === "letter" ? null : next); try { await onProjectChanged?.(); } catch (e) { console.error("[commander] project reload after avatar save failed", e); } }} />
              : <ManagerAvatar avatar={null} name={scope.projectName} color={scope.projectColor} size={60} />)
            : <span className="commander-header-art" aria-hidden="true" inert>
            <Dormouse size={56} priority={MASCOT_PRIORITY.header} mood={(state?.status.running ?? 0) > 0 ? 2 : (state?.status.needs_you ?? 0) > 0 ? 4 : 0} label={(state?.status.running ?? 0) > 0 ? "Working" : "Ready"} pauseControl={false} />
          </span>}
          {!(manager && managedProject) && <button type="button" className="commander-avatar-open" aria-label={`${name} tools`} aria-expanded={tools.open} title="Open tools" onClick={() => choose(t => ({ ...t, open: !tools.open }))} />}
        </div>
        <span className="commander-header-pill" data-manager={manager || undefined}>
          <strong className="commander-title">{manager
            ? <span className="chief-header-title"><i style={{ background: scope.projectColor ?? "var(--muted-foreground)" }} aria-hidden="true" />{name}<span className="chief-header-role">Manager</span></span>
            : name}</strong>
          {manager && managedProject && <ManagerObjectiveLine projectId={managedProject.id} objective={managedProject.objective} onSaved={onProjectChanged} />}
          {state && <small className="commander-status" role="status">{statusText(state.status)}</small>}
        </span>
      </div>
      <div className="commander-header-actions">
        {!manager && <button type="button" className="commander-header-btn" onClick={() => choose(t => ({ open: true, tab: "settings", n: t.n + 1 }))}><Settings size={15} aria-hidden="true" /><span>Settings</span></button>}
        <button type="button" className="commander-header-btn" aria-expanded={tools.open} onClick={() => choose(t => ({ ...t, open: !tools.open }))}><Wrench size={15} aria-hidden="true" /><span>Tools</span>{!tools.open && waitingCount > 0 && <b className="commander-tools-badge" aria-hidden="true" title={`${waitingCount} waiting on you`}>{waitingCount}</b>}</button>
      </div>
    </header>

    {state?.model_notice && <p className="commander-banner" role="status"><CircleAlert size={14} aria-hidden="true" />{state.model_notice}</p>}
    {error && <p className="commander-banner commander-error" role="alert"><CircleAlert size={14} aria-hidden="true" />Couldn't refresh {name}: {error}</p>}

    <div className="commander-surface">
      {cards.length > 0 && away && <aside className="commander-away" aria-label="While you were away">
        <strong>Welcome back</strong><span className="commander-away-gap">{awayGap(away.gap)}</span>
        {cards.map(c => <button key={c.id} type="button" className="commander-away-card" data-kind={c.kind} title={c.detail || undefined} onClick={() => followCard(c)}>{c.title}</button>)}
        <button type="button" className="commander-icon-btn commander-away-dismiss" aria-label="Dismiss" onClick={() => setDismissed(true)}><X size={14} aria-hidden="true" /></button>
      </aside>}
      {threadId
        ? <div className="commander-conversation"><ManagerAvatarContext.Provider value={manager && managedProject ? { avatar: managedProject.manager_avatar, name: scope.projectName, color: scope.projectColor } : null}><DecisionNotesContext.Provider value={decisionNotes}><CommanderTrailingContext.Provider value={tray}>{renderConversation(threadId)}</CommanderTrailingContext.Provider></DecisionNotesContext.Provider></ManagerAvatarContext.Provider></div>
        : manager
          ? <div className="commander-empty-chat">{data.loaded ? <FirstRun name={name} projectId={managedProject?.id} objective={managedProject?.objective} onObjectiveSaved={onProjectChanged} starting={starting} onSend={onFirstMessage ? t => { startFirst(t).catch(() => {}); } : undefined}
            composer={renderFirstComposer?.({ starting, send: startFirst })} /> : <p>Loading…</p>}{tray}</div>
          : <div className="commander-empty-chat"><p>{state ? `Say hello to ${name}. Your first message starts the conversation.` : "Loading…"}</p>{tray}</div>}

      {!manager && !threadId && state && <button type="button" className="commander-send" onClick={() => onNewThread(state.project.id)}>Start conversation</button>}

    </div>
    </div>

    {tools.open && !docked && <div className="commander-tools-backdrop" aria-hidden="true" onClick={() => choose(t => ({ ...t, open: false }))} />}
    {tools.open && <CommanderTools key={scopeProjectId(scope) ?? "commander"} scope={scope} threads={toolThreads} allThreads={threads} commanderName={name} data={data} projects={projects} schedules={schedules} commanderId={state?.project.id}
      initialTab={tools.tab} tabRequest={tools.n} docked={docked} onTabChange={tab => setTools(t => ({ ...t, tab }))}
      onOpenThread={id => { if (!docked) choose(t => ({ ...t, open: false })); onOpenThread(id); }} onReplyToThread={onReplyToThread} onManageSchedules={onManageSchedules} renderSchedules={renderSchedules} onClose={() => choose(t => ({ ...t, open: false }))} />}
  </section>;
}
