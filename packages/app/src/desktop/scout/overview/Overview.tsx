import { syncHealth } from "../sync-health";
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { DndContext, DragOverlay, KeyboardSensor, PointerSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { Bell, Calendar, CheckSquare, Code2, FileText, Mail, MessageSquare, Sparkles, StickyNote, User, Video } from "lucide-react";
import { TooltipProvider } from "@freddai/ui/components/tooltip";
import { ScoutTopBar, HeaderIconButton } from "./ScoutTopBar";
import type { Bucket, Item, ItemType, ScoutState } from "../types";
import { NO_PROJECT_SECTION_ID, type ScoutProject } from "../assignment";
import {
  formatClock, currentCheck, lastFinishedCheck, lastLookAt, overviewCounts, overviewItems, overviewTotals, noteExcerpt, pluralize, relTime, sourceById,
  statusDot, tileIsEmpty, toCheckCount, uncheckedItems, dashboardSections, UNASSIGNED_SECTION_ID, type DashboardSection, type InboxTileModel, type OverviewTotals,
} from "./overview-model";
import { useOverviewColumns, type ColumnsPreference } from "./columnsPreference";
import { UndoButton } from "../proposals/ProposalParts";
import { attentionOf } from "../attention";
import type { Proposal } from "../auto-api";
import { ACTION_LABEL } from "../proposals/proposals-model";
import type { Note } from "../types";
import { isNoteUnread } from "../notes/notes-api";
import "./overview.css";
import { InboxEmpty, useInboxScope } from "../InboxFilter";
import { inboxMatchesBucket } from "../inbox-filter";
import { sourceDisplayName } from "../source-display";

export interface OverviewProps {
  state: ScoutState;
  now: number;
  onOpenItem: (ctx: { itemId: string }) => void;
  /** "Run inflow now": opens the inflow inbox view (the only inflow). */
  onOpenInflow: () => void;
  /** Starts a pull from the first agent account. Undefined: no account to run with, so the button is disabled with the reason. */
  onRunInflowNow?: () => void;
  /** "N to check": pending host proposals + unchecked items. Defaults to the unchecked items alone. */
  toCheck?: number;
  onSeeWrapUp: (checkId: string) => void;
  /** Header "Buckets N": straight to the buckets page. */
  onOpenBuckets?: () => void;
  /** Header "Sources N": straight to the sources page. */
  onOpenSources?: () => void;
  /** Header menu "Activity": the page listing what Scout did. */
  onOpenActivity?: () => void;
  /** `scout_auto_undo` for an item a bucket ran on (its `proposalId`). */
  onUndo?: (proposalId: string) => void;
  /** The host proposal behind an item (its `proposalId` run or pending decision), so a needs-you row can say why. Without it the reason comes from the item alone. */
  proposalOf?: (itemId: string) => Proposal | undefined;
  /** Tasks checkbox: mark a todo item done. */
  onTaskDone?: (itemId: string) => void;
  actions?: ReactNode;
  /** Scout notes kept by "Keep a note updated" steps; each shows as a row in its workspace's "Notes" tile (or the "No workspace" tile). */
  notes?: Note[];
  onOpenNote?: (noteId: string) => void;
  /** Set while the host data behind the tiles (automation state, proposals) is being retried or failed to load. Tiles then say so instead of "all clear" / "Nothing here", which would claim an empty result that was never read. */
  hostStatus?: { kind: "retrying" | "error"; message?: string; onRetry?: () => void };
  /** The host renders the top bar itself (ScoutApp, so it stays put across Overview/Buckets/Sources); the Overview then renders only its content. */
  hideTopBar?: boolean;
  /** Dropping a source card on another workspace section. Same action as the Sources settings page ("inbox_move"). A throw or rejection is shown on the Overview. */
  onMoveSource?: (sourceId: string, workspaceId: string) => void | Promise<unknown>;
  /** Freddai's projects, to name the project an inbox is assigned to on its card. Absent = no project names. */
  projects?: ScoutProject[];
  /** The "Assign inboxes" button of the Unassigned section: opens the Sources page with the first unassigned inbox's picker focused. Falls back to `onOpenSources`. */
  onAssignInboxes?: () => void;
}

/** What a drop of a source card does: the move to make, or null (no target, "Unassigned" is not a target, or the card's own workspace). */
export function resolveDrop(activeSourceId: string, overWorkspaceId: string | null | undefined, currentWorkspaceId: string | null | undefined): { sourceId: string; workspaceId: string } | null {
  if (!overWorkspaceId || overWorkspaceId === UNASSIGNED_SECTION_ID || overWorkspaceId === NO_PROJECT_SECTION_ID || overWorkspaceId === currentWorkspaceId) return null;
  return { sourceId: activeSourceId, workspaceId: overWorkspaceId };
}

const TYPE_ICON: Record<ItemType, typeof Mail> = {
  email: Mail, email_draft: Mail, slack: MessageSquare, event: Calendar, meeting: Video, todo: CheckSquare,
  code: Code2, note: FileText, contact: User, notification: Bell,
};

function ItemLine({ item, state, now, onOpen, onUndo, proposal, hideSource }: { item: Item; state: ScoutState; now: number; onOpen: () => void; onUndo?: (proposalId: string) => void; proposal?: Proposal; /** Inside a source card the source is the card itself. */ hideSource?: boolean }) {
  const attention = attentionOf(item, proposal);
  const Icon = TYPE_ICON[item.type] ?? FileText;
  const src = sourceById(state, item.sourceId);
  const dot = statusDot(item);
  const undo = item.autoRun && item.proposalId && onUndo;
  return (
    <div className="sov-item-wrap">
    <button type="button" className="sov-item" data-lane={item.lane} data-testid={`item-${item.id}`} onClick={onOpen} aria-label={`Open ${item.title}`}>
      <span className="sov-item-row">
        <Icon size={14} className="sov-item-icon" aria-hidden="true" />
        <span className="sov-item-title">{item.title}</span>
        {dot !== "none" && (
          <span className={`sov-dot sov-dot-${dot}`} data-dot={dot} aria-hidden="true">
            {(dot === "purple" || dot === "green") && <Sparkles size={11} />}
          </span>
        )}
      </span>
      {attention && <span className="sov-attn" data-testid="row-attention" data-kind={attention.kind} title={attention.detail ?? attention.short}>{attention.short}</span>}
      <span className="sov-item-meta">
        {item.isNew && <span className="sov-new">New</span>}
        {src && !hideSource && <span>{sourceDisplayName(src)}</span>}
        <span className="sov-muted">{relTime(item.receivedAt, now)}</span>
      </span>
      {item.autoRun ? (
        <span className="sov-pill sov-pill-green"><Sparkles size={11} aria-hidden="true" /><span className="sov-pill-text">{item.autoRun.text} · {Math.round(item.autoRun.confidence * 100)}%</span>{!undo && item.autoRun.undoable && <span className="sov-undo">Undo</span>}</span>
      ) : item.suggestion ? (
        <span className="sov-pill sov-pill-purple"><Sparkles size={11} aria-hidden="true" /><span className="sov-pill-text">{item.suggestion.text} · {Math.round(item.suggestion.confidence * 100)}%</span></span>
      ) : null}
    </button>
    {undo && <UndoButton item={item} onUndo={onUndo} className="sov-undo sov-undo-btn" />}
    </div>
  );
}

const shortDate = (ts: number) => new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** A row of the Follow-ups section: "{who}: {what}" and the nudge date. Opens the item. */
function FollowUpLine({ item, onOpen }: { item: Item; onOpen: () => void }) {
  const w = item.waiting;
  return (
    <button type="button" className="sov-followup" data-lane={item.lane} data-testid={`item-${item.id}`} onClick={onOpen} aria-label={`Open ${item.title}`}>
      <span className="sov-followup-text">{w ? <><strong>{w.on}</strong>: {w.what}</> : item.title}</span>
      {w?.nudgeAt !== undefined && <span className="sov-muted sov-followup-nudge" data-testid="followup-nudge">nudge {shortDate(w.nudgeAt)}</span>}
    </button>
  );
}

/** A todo item in its tile's Tasks section: checkbox marks it done. */
function TaskLine({ item, onOpen, onDone }: { item: Item; onOpen: () => void; onDone?: (id: string) => void }) {
  const done = item.status === "done";
  const due = item.data.kind === "todo" ? item.data.due : undefined;
  return (
    <div className="sov-task" data-testid={`task-${item.id}`}>
      <input type="checkbox" checked={done} disabled={done || !onDone} aria-label={`Mark ${item.title} done`} onChange={() => onDone?.(item.id)} />
      <button type="button" className="sov-task-title" onClick={onOpen}>{item.title}</button>
      {due !== undefined && <span className="sov-muted sov-task-due" data-testid="task-due">due {shortDate(due)}</span>}
    </div>
  );
}

/** "Unsubscribe → Archive" from the enabled steps. */
export const stepChain = (b: Bucket): string => b.steps.filter(s => s.enabled !== false).map(s => ACTION_LABEL[s.kind] ?? s.label).join(" → ");

function SuggestedBuckets({ buckets, creating, onCreate, onDismiss }: { buckets: Bucket[]; creating?: string; onCreate?: (id: string) => void; onDismiss?: (id: string) => void }) {
  return (
    <section className="sov-sugg" aria-label="Suggested buckets">
      {buckets.map(b => (
        <div key={b.id} className="sov-sugg-card" data-testid={`suggested-${b.id}`}>
          <div className="sov-sugg-head"><span className="sov-sugg-code">{b.code}</span><strong>{b.name}</strong><span className="sov-muted">Suggested bucket</span></div>
          <p className="sov-sugg-summary">{b.suggestion?.summary ?? b.description ?? b.catches?.summary ?? ""}</p>
          <div className="sov-sugg-chain">{stepChain(b)}</div>
          <div className="sov-sugg-actions">
            <button type="button" className="sov-primary sov-primary-sm" disabled={!onCreate || creating === b.id} onClick={() => onCreate?.(b.id)}>{creating === b.id ? "Creating…" : "Create bucket"}</button>
            <button type="button" className="sov-suggest" disabled={!onDismiss || creating === b.id} onClick={() => onDismiss?.(b.id)}>Not now</button>
          </div>
        </div>
      ))}
    </section>
  );
}

/** Suggested buckets and suggested items, split the same way the top bar's count is. */
export function suggestionLists(state: ScoutState) {
  const suggestions = state.items.items.filter(i => i.suggestion);
  const suggestedBuckets = state.buckets.buckets.filter(b => b.suggested && (!b.suggestion || b.suggestion.status === "pending"));
  return { suggestions, legacySuggested: suggestedBuckets.filter(b => !b.suggestion), pendingSuggested: suggestedBuckets.filter(b => b.suggestion?.status === "pending") };
}

/** The Suggestions content: other suggestions as chips plus the pending suggested buckets. Shown inside the Inflow page (opened by its "Suggestions" button). */
export function SuggestionsRow({ state, onOpenItem, onOpenBucket, onCreateSuggested, onDismissSuggested, creatingBucketId, onClose }: {
  state: ScoutState; onOpenItem: (itemId: string) => void; onOpenBucket?: (bucketId: string) => void;
  onCreateSuggested?: (bucketId: string) => void; onDismissSuggested?: (bucketId: string) => void; creatingBucketId?: string; onClose?: () => void;
}) {
  const { suggestions, legacySuggested, pendingSuggested } = suggestionLists(state);
  const empty = suggestions.length === 0 && legacySuggested.length === 0 && pendingSuggested.length === 0;
  return (
    <div className="sov sov-sugg-wrap"><section className="sov-sugg-row" id="sov-suggestions-row" data-testid="suggestions-row" aria-label="Suggestions">
      {onClose && <div className="sov-sugg-head-row"><strong>Suggestions</strong><button type="button" className="sov-suggest" data-testid="suggestions-back" onClick={onClose}>Back to inflow</button></div>}
      {empty && <p className="sov-muted" data-testid="suggestions-empty">No suggestions right now.</p>}
      {(suggestions.length > 0 || legacySuggested.length > 0) && (
        <div className="sov-sugg-items" aria-label="Other suggestions">
          {legacySuggested.map(b => <button key={b.id} type="button" className="sov-suggest" onClick={() => onOpenBucket?.(b.id)}>{b.name} <span className="sov-muted">Suggested bucket</span></button>)}
          {suggestions.map(i => <button key={i.id} type="button" className="sov-suggest" onClick={() => onOpenItem(i.id)}>{i.title}</button>)}
        </div>
      )}
      {pendingSuggested.length > 0 && <SuggestedBuckets buckets={pendingSuggested} creating={creatingBucketId} onCreate={onCreateSuggested} onDismiss={onDismissSuggested} />}
    </section></div>
  );
}

type LineHandlers = Pick<OverviewProps, "onUndo" | "proposalOf" | "onTaskDone" | "onOpenNote" | "hostStatus">;

const NOTES_SHOWN = 5;
const sortNotes = (notes: Note[]): Note[] => [...notes].sort((a, b) => Number(isNoteUnread(b)) - Number(isNoteUnread(a)) || b.updatedAt - a.updatedAt);

/** A notepad as a row in its workspace's "Notes" tile: icon, title, "updated …" and an unread dot. Same row styling as an item. */
function NoteLine({ note, now, onOpen }: { note: Note; now: number; onOpen?: (id: string) => void }) {
  const unread = isNoteUnread(note);
  const excerpt = useMemo(() => noteExcerpt(note.markdown), [note.markdown]);
  return (
    <div className="sov-item-wrap">
      <button type="button" className="sov-item" data-testid="tile-note" data-unread={unread ? "true" : "false"} aria-label={`Note ${note.title}, ${unread ? "unread" : "read"}`} onClick={() => onOpen?.(note.id)}>
        <span className="sov-item-row">
          <StickyNote size={14} className="sov-item-icon" aria-hidden="true" />
          <span className={`sov-item-title${unread ? " sov-note-unread-title" : ""}`}>{note.title}</span>
          {unread && <span className="sov-unread-dot" data-testid="note-unread-dot" aria-hidden="true" />}
        </span>
        <span className="sov-item-meta"><span className="sov-muted">updated {relTime(note.updatedAt, now)}</span></span>
        {excerpt && <span className="sov-note-excerpt" data-testid="note-excerpt">{excerpt}</span>}
      </button>
    </div>
  );
}

/** The notepad rows of one tile: unread first then newest; above three, the rest sit behind "N more notes". */
function NoteLines({ notes, now, onOpen }: { notes: Note[]; now: number; onOpen?: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const sorted = useMemo(() => sortNotes(notes), [notes]);
  if (!sorted.length) return null;
  const shown = all || sorted.length <= NOTES_SHOWN ? sorted : sorted.slice(0, NOTES_SHOWN);
  const hidden = sorted.length - shown.length;
  return (
    <div className="sov-notes" aria-label="Notepads">
      {shown.map(n => <NoteLine key={n.id} note={n} now={now} onOpen={onOpen} />)}
      {hidden > 0 && <button type="button" className="sov-more sov-muted sov-more-btn" data-testid="tile-notes-more" onClick={() => setAll(true)}>{hidden} more {hidden === 1 ? "note" : "notes"}</button>}
    </div>
  );
}

/** A tile of notepads: the "Notes" tile of a workspace, or the "No workspace" tile of notes that belong to none. */
function NotesTile({ title, notes, now, onOpen, testId }: { title: string; notes: Note[]; now: number; onOpen?: (id: string) => void; testId: string }) {
  return (
    <section className="sov-tile sov-tile-notes" aria-label={`Notes: ${title}`} data-testid={testId}>
      <header className="sov-tile-head"><div className="sov-tile-title"><h4>{title}</h4></div></header>
      <div className="sov-lines"><NoteLines notes={notes} now={now} onOpen={onOpen} /></div>
    </section>
  );
}

/** Puts each note in its workspace: its own workspace when it exists, else its bucket's workspace, else the "No workspace" tile. */
export function assignNotes(notes: Note[], state: ScoutState): { byWorkspace: Map<string, Note[]>; orphans: Note[] } {
  const known = new Set(state.items.workspaces.map(w => w.id));
  const byWorkspace = new Map<string, Note[]>();
  const orphans: Note[] = [];
  for (const n of notes) {
    const bucketWorkspace = state.buckets.buckets.find(b => b.id === n.bucketId)?.workspaceId;
    const id = n.workspaceId && known.has(n.workspaceId) ? n.workspaceId : bucketWorkspace && known.has(bucketWorkspace) ? bucketWorkspace : undefined;
    if (!id) { orphans.push(n); continue; }
    byWorkspace.set(id, [...(byWorkspace.get(id) ?? []), n]);
  }
  return { byWorkspace, orphans };
}

const Section = ({ title, label, children }: { title: string; label: string; children: ReactNode }) => (
  <div className="sov-section" aria-label={label}>
    <h5 className="sov-bucket-name">{title}</h5>
    {children}
  </div>
);

type TileProps = { tile: InboxTileModel; state: ScoutState; now: number; onOpenItem: OverviewProps["onOpenItem"] } & LineHandlers;

/** A source card you can pick up by its header (pointer or keyboard). Cards without an inbox are not draggable. */
function Tile(props: TileProps & { sectionId: string }) {
  const { sectionId, ...rest } = props;
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: props.tile.id, data: { sectionId }, disabled: !!props.tile.noInbox });
  const handle = props.tile.noInbox ? undefined : { ...attributes, ...listeners, "aria-label": `Move ${props.tile.name} to another workspace`, "data-testid": `drag-handle-${props.tile.id}`, "data-drag-handle": "" };
  return <TileView {...rest} rootRef={setNodeRef} dragging={isDragging} handle={handle} />;
}

function TileView({ tile, state, now, onOpenItem, onUndo, proposalOf, onTaskDone, hostStatus, rootRef, dragging, handle, overlay }: TileProps & { rootRef?: (el: HTMLElement | null) => void; dragging?: boolean; handle?: Record<string, unknown>; overlay?: boolean }) {
  const empty = tileIsEmpty(tile);
  const unread = hostStatus && !tile.paused && empty;
  const health = syncHealth({ kind: tile.kind ?? "gmail", syncState: tile.syncState ?? "live", lastSyncedAt: tile.lastSyncedAt, lastError: tile.lastError, lastErrorAt: tile.lastErrorAt }, now);
  const judged = !tile.paused && !tile.noInbox && tile.kind !== undefined;
  const failed = judged && health.kind === "failed";
  const stale = judged && health.kind === "stale";
  const pill = tile.paused ? { text: "Paused", kind: "muted" } : unread ? { text: hostStatus.kind === "retrying" ? "Reconnecting" : "Not loaded", kind: "muted" }
    : failed ? { text: "Sync failed", kind: "need" } : tile.needYou ? { text: `${tile.needYou} need you`, kind: "need" }
    : stale && empty ? { text: health.kind === "stale" && health.since ? "Out of date" : "Not synced", kind: "muted" }
    : tile.unsortedCount ? { text: `${tile.unsortedCount} unsorted`, kind: "muted" } : { text: "All clear", kind: "clear" };
  const syncError = failed || stale;
  const failedAt = health.kind === "failed" && typeof health.at === "number" ? ` ${relTime(health.at, now)}` : "";
  const meta = [typeof tile.lastSyncedAt === "number" ? `Synced ${relTime(tile.lastSyncedAt, now)}` : failed || stale ? "Never synced" : null, failed ? `Sync failed${failedAt}` : stale && typeof tile.lastSyncedAt === "number" ? "Out of date" : null].filter(Boolean).join(" · ");
  const open = (i: Item) => () => onOpenItem({ itemId: i.id });
  return (
    <section ref={rootRef} className="sov-tile" aria-label={overlay ? undefined : `Inbox ${tile.name}`} data-testid={overlay ? undefined : `tile-${tile.id}`} data-paused={tile.paused || undefined} data-dragging={dragging || undefined} data-overlay={overlay || undefined}>
      <header className="sov-tile-head" {...handle}>
        <div className="sov-tile-title">
          <div className="sov-tile-title-row">
            <h4 style={{ color: tile.color }}>{tile.name}</h4>
            <span className="sov-status-pill" data-kind={pill.kind} data-testid="tile-summary">{pill.text}</span>
          </div>
          {tile.projectName && <span className="sov-tile-project sov-muted" data-testid="tile-project">Project: {tile.projectName}</span>}
          {meta && <span className={`sov-tile-meta${syncError ? " sov-tile-meta-error" : " sov-muted"}`} data-testid="tile-meta">{meta}</span>}
        </div>
      </header>
      {!tile.paused && !tile.noInbox && (
        <div className="sov-stats" data-testid="tile-stats">
          <span className="sov-stat" data-zero={tile.needYou === 0 || undefined}><strong>{tile.needYou}</strong> Need you</span>
          <span className="sov-stat" data-zero={tile.waitingCount === 0 || undefined}><strong>{tile.waitingCount}</strong> Waiting</span>
          <span className="sov-stat" data-zero={tile.taskCount === 0 || undefined}><strong>{tile.taskCount}</strong> Tasks</span>
        </div>
      )}
      <div className="sov-lines">
        {tile.needs.length > 0 && <Section title="Needs you" label={`Needs you in ${tile.name}`}>
          {tile.needs.map(i => <ItemLine key={i.id} item={i} state={state} now={now} onOpen={open(i)} onUndo={onUndo} proposal={proposalOf?.(i.id)} hideSource />)}
        </Section>}
        {tile.waiting.length > 0 && <Section title="Follow-ups" label={`Follow-ups in ${tile.name}`}>
          {tile.waiting.map(i => <FollowUpLine key={i.id} item={i} onOpen={open(i)} />)}
        </Section>}
        {tile.tasks.length > 0 && <div className="sov-tasks" aria-label={`Tasks in ${tile.name}`}>
          <h5 className="sov-bucket-name">Tasks</h5>
          {tile.tasks.map(i => <TaskLine key={i.id} item={i} onOpen={open(i)} onDone={onTaskDone} />)}
        </div>}
        {tile.unsorted.length > 0 && <Section title="Unsorted" label={`Unsorted in ${tile.name}`}>
          {tile.unsorted.map(i => <ItemLine key={i.id} item={i} state={state} now={now} onOpen={open(i)} onUndo={onUndo} proposal={proposalOf?.(i.id)} hideSource />)}
        </Section>}
        {tile.running.length > 0 && <Section title="Running" label={`Running in ${tile.name}`}>
          {tile.running.map(i => <ItemLine key={i.id} item={i} state={state} now={now} onOpen={open(i)} onUndo={onUndo} proposal={proposalOf?.(i.id)} hideSource />)}
        </Section>}
        {tile.more > 0 && <div className="sov-more sov-muted">{tile.more} more</div>}
        {empty && (tile.paused
          ? <div className="sov-empty sov-muted" data-testid="tile-paused">Paused. Scout is not reading this inbox.</div>
          : hostStatus
            ? <div className="sov-empty sov-muted" role={hostStatus.kind === "error" ? "alert" : "status"} data-testid="sov-host-status">{hostStatus.kind === "retrying" ? "Reconnecting to your Mac…" : "Could not load this."}{hostStatus.kind === "error" && hostStatus.onRetry && <> <button type="button" className="sov-suggest" onClick={hostStatus.onRetry}>Retry</button></>}</div>
            : failed ? <div className="sov-empty sov-tile-meta-error" role="alert" data-testid="tile-sync-failed">Mail is not syncing{health.kind === "failed" && health.error ? `: ${health.error.trim().replace(/[.!?\s]+$/, "")}` : ""}. This inbox is not up to date.</div>
            : stale ? <div className="sov-empty sov-tile-meta-error" role="status" data-testid="tile-sync-stale">{typeof tile.lastSyncedAt === "number" ? `Last synced ${relTime(tile.lastSyncedAt, now)}: this inbox is out of date.` : "This inbox has not synced yet."} Open Sources and run the inflow.</div>
            : <div className="sov-empty sov-muted" data-testid="tile-clear">All clear. Nothing needs you.</div>)}
      </div>
    </section>
  );
}

/** Inline style of a cards grid: "auto" keeps the CSS default, a number sets the column cap (`--sov-cols`, see `.sov-grid[data-cols]`). */
const gridProps = (columns: ColumnsPreference) => columns === "auto" ? {} : { "data-cols": columns, style: { "--sov-cols": columns } as CSSProperties };

/** One compact row of totals across every card. Zero values are muted. */
function SummaryStrip({ totals }: { totals: OverviewTotals }) {
  const chips: [number, string, string][] = [[totals.needYou, "need you", "need"], [totals.waiting, "waiting on others", "waiting"], [totals.tasks, "open tasks", "tasks"], [totals.unreadNotes, "unread notes", "notes"]];
  return (
    <div className="sov-summary" data-testid="overview-summary" aria-label="Totals">
      {chips.map(([n, label, key]) => <span key={key} className="sov-summary-chip" data-zero={n === 0 || undefined} data-testid={`summary-${key}`}><strong>{n}</strong> {label}</span>)}
    </div>
  );
}

function WorkspaceBlock({ section, state, now, onOpenItem, columns, notes, onOpenNote, onAssignInboxes, ...line }: { section: DashboardSection; state: ScoutState; now: number; onOpenItem: OverviewProps["onOpenItem"]; columns: ColumnsPreference; notes: Note[]; onAssignInboxes?: () => void } & LineHandlers) {
  const { setNodeRef, isOver } = useDroppable({ id: section.id, disabled: section.unassigned || section.noWorkspace });
  return (
    <section ref={setNodeRef} className="sov-ws" aria-label={section.unassigned ? "Unassigned inboxes" : section.noWorkspace ? "Inboxes in projects without a workspace" : `Workspace ${section.name}`} data-testid={`section-${section.id}`} data-unassigned={section.unassigned || undefined} data-drop-over={isOver || undefined}>
      <header className="sov-ws-head">
        <h3 className="sov-ws-name" style={section.color ? { color: section.color } : undefined}>{section.name}</h3>
      </header>
      {section.unassigned && (
        <p className="sov-ws-prompt" role="status" data-testid="unassigned-prompt">
          These inboxes are not assigned to a workspace or project yet.
          {onAssignInboxes && <> <button type="button" className="sov-suggest" data-testid="assign-inboxes" onClick={onAssignInboxes}>Assign inboxes</button></>}
        </p>
      )}
      <div className="sov-grid" {...gridProps(columns)}>
        {section.tiles.map(t => <Tile key={t.id} sectionId={section.id} tile={t} state={state} now={now} onOpenItem={onOpenItem} onOpenNote={onOpenNote} {...line} />)}
        {notes.length > 0 && <NotesTile title="Notes" notes={notes} now={now} onOpen={onOpenNote} testId={`notes-${section.id}`} />}
        {!section.tiles.length && !notes.length && !section.unassigned && <p className="sov-muted sov-ws-empty" data-testid="workspace-empty">No inboxes in this workspace yet. Assign one on the Sources page.{onAssignInboxes && <> <button type="button" className="sov-suggest" onClick={onAssignInboxes}>Open Sources</button></>}</p>}
      </div>
    </section>
  );
}

export { HeaderIconButton };

export function Overview(props: OverviewProps) {
  return <TooltipProvider><OverviewBody {...props} /></TooltipProvider>;
}

function OverviewBody({ state, now, onOpenItem, onOpenInflow, onRunInflowNow, toCheck, onSeeWrapUp, onOpenBuckets, onOpenSources, onOpenActivity, actions, onUndo, proposalOf, onTaskDone, notes, onOpenNote, hostStatus, hideTopBar, onMoveSource, projects, onAssignInboxes }: OverviewProps) {

  const counts = useMemo(() => overviewCounts(overviewItems(state)), [state]);
  const { selected } = useInboxScope();
  const allSections = useMemo(() => dashboardSections(state, projects), [state, projects]);
  /** One inbox picked: only its card, under its workspace heading (the other cards and empty workspaces go). "All" is the whole dashboard. */
  const sections = useMemo(() => selected === "all" ? allSections
    : allSections.map(s => { const tiles = s.tiles.filter(t => t.id === selected); return { ...s, tiles, needYou: tiles.reduce((n, t) => n + t.needYou, 0) }; }).filter(s => s.tiles.length > 0), [allSections, selected]);
  /** Notes follow their bucket's inboxes (a note has no inbox of its own): with one picked, only notes of buckets covering it, shown in that inbox's workspace. Notes with no such bucket show only under "All". */
  const scopedNotes = useMemo(() => selected === "all" ? notes ?? [] : (notes ?? []).filter(n => { const b = state.buckets.buckets.find(x => x.id === n.bucketId); return !!b && inboxMatchesBucket(selected, b); }), [notes, selected, state.buckets.buckets]);
  const { byWorkspace: workspaceNotes, orphans: orphanNotes } = useMemo(() => {
    if (selected === "all") return assignNotes(scopedNotes, state);
    return { byWorkspace: new Map(sections.length ? [[sections[0]!.id, scopedNotes]] : []), orphans: [] as Note[] };
  }, [scopedNotes, state, selected, sections]);
  const line = { onUndo, proposalOf, onTaskDone, onOpenNote, hostStatus };
  const unchecked = useMemo(() => uncheckedItems(state), [state]);
  const checkCount = toCheck ?? toCheckCount(state, []);
  const [columns] = useOverviewColumns();
  const totals = useMemo(() => overviewTotals(sections, scopedNotes), [sections, scopedNotes]);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor));
  const [dragId, setDragId] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | undefined>();
  const dragTile = dragId ? sections.flatMap(s => s.tiles).find(t => t.id === dragId) : undefined;
  const reportMoveError = (sourceId: string, e: unknown) => {
    const message = e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
    console.error("scout-overview.move_source_failed", { sourceId, message });
    setMoveError(`Could not move this inbox: ${message}`);
  };
  const onDragStart = (e: DragStartEvent) => { setDragId(String(e.active.id)); setMoveError(undefined); };
  const onDragEnd = (e: DragEndEvent) => {
    setDragId(null);
    const sourceId = String(e.active.id);
    const move = resolveDrop(sourceId, e.over ? String(e.over.id) : null, e.active.data.current?.sectionId as string | undefined);
    if (!move) return;
    if (!onMoveSource) { reportMoveError(sourceId, "moving inboxes is not available here"); return; }
    try { Promise.resolve(onMoveSource(move.sourceId, move.workspaceId)).catch(err => reportMoveError(sourceId, err)); } catch (err) { reportMoveError(sourceId, err); }
  };
  const done = lastFinishedCheck(state.checks.checks);
  const lookAt = lastLookAt(state);

  let banner: ReactNode = null;
  const openCheck = currentCheck(state.checks.checks);
  const newCount = openCheck ? Math.max(openCheck.counts.in, unchecked.length) : unchecked.length;
  // New items are counted by the "new since last sync" chip in the header; no second banner for them.
  if (!(unchecked.length > 0 || openCheck) && done?.finishedAt) {
    const c = done.counts;
    banner = (
      <div className="sov-banner sov-banner-clear" role="status">
        <span className="sov-banner-text"><strong>Inflow cleared at {formatClock(done.finishedAt)}</strong> · {c.in} in · {c.handled} handled by buckets · {done.decisions.length} checked by you · {unchecked.length} left{done.rulesLearned.length ? ` · ${pluralize(done.rulesLearned.length, "new rule")}` : ""}{done.nextCheckAt ? ` · Next check ${formatClock(done.nextCheckAt)}` : ""}</span>
        <button type="button" className="sov-link" onClick={() => onSeeWrapUp(done.id)}>See wrap-up</button>
      </div>
    );
  }

  return (
    <div className="sov" data-testid="overview">
      {!hideTopBar && <ScoutTopBar state={state} current="overview" toCheck={toCheck} onRunInflowNow={onRunInflowNow} onOpenInflow={onOpenInflow}
        onOpenBuckets={onOpenBuckets} onOpenSources={onOpenSources} onOpenActivity={onOpenActivity}
        actions={actions} />}
      {banner}
      <SummaryStrip totals={totals} />
      {moveError && <div className="sov-banner sov-banner-error" role="alert" data-testid="move-error"><span className="sov-banner-text">{moveError}</span><button type="button" className="sov-link" onClick={() => setMoveError(undefined)}>Dismiss</button></div>}
      <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => setDragId(null)}>
      {selected !== "all" && sections.length === 0 && <InboxEmpty what="items" testId="overview-inbox-empty" />}
      {sections.map(s => <WorkspaceBlock key={s.id} section={s} state={state} now={now} onOpenItem={onOpenItem} columns={columns} notes={workspaceNotes.get(s.id) ?? []} onAssignInboxes={onAssignInboxes ?? onOpenSources} {...line} />)}
      <DragOverlay dropAnimation={null}>
        {dragTile ? <div className="sov-drag-overlay"><TileView tile={dragTile} state={state} now={now} onOpenItem={onOpenItem} {...line} overlay /></div> : null}
      </DragOverlay>
      </DndContext>
      {orphanNotes.length > 0 && (
        <section className="sov-ws" aria-label="Notes without a workspace">
          <div className="sov-grid"><NotesTile title="No workspace" notes={orphanNotes} now={now} onOpen={onOpenNote} testId="tile-unassigned-notes" /></div>
        </section>
      )}
    </div>
  );
}
