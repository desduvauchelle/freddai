import type { InflowCheck, Item, ItemStatus, ItemType, Note, ScoutState, Source, SourceKind, SyncState } from "../types";
import { inboxName } from "../source-display";
import { listedSources } from "../sources/sources-model";
import { isNoteUnread } from "../notes/notes-api";
import { NO_PROJECT_SECTION_ID, NO_WORKSPACE_PROJECTS_LABEL, resolveAssignment, type ScoutProject } from "../assignment";

/** Not yet processed: sits in the Inflow check, never on the Overview. */
export const isUnprocessed = (i: Item) => i.status === "new" || i.status === "to_check";
/** The item's source is known and neither paused nor removed. An unknown source counts as active so nothing silently disappears. */
export function fromActiveSource(state: ScoutState, item: Item): boolean {
  const s = state.items.sources.find(x => x.id === item.sourceId);
  return !s || (!s.paused && !s.removed);
}

/** Live processed work: needs_review / waiting, or handled with a run still running. Unprocessed (new / to_check), done, ignored, snoozed and finished handled items stay off the Overview. */
const LIVE_STATUS: ItemStatus[] = ["needs_review", "waiting"];
export const isVisible = (i: Item) => LIVE_STATUS.includes(i.status) || (i.status === "handled" && i.run?.status === "running");
export const TILE_FOCUS_CAP = 4;
export const TILE_BACKLOG_CAP = 3;
export const TILE_NEEDS_CAP = 4;
export const TILE_WAITING_CAP = 3;
export const TILE_TASKS_CAP = 4;
export const TILE_OTHER_CAP = 3;
export const needsYou = (i: Item) => i.status === "to_check" || i.status === "needs_review";

export type DotKind = "red" | "amber" | "purple" | "green" | "none";
/** Right-hand status dot of an item line. Red beats the agent states. */
export function statusDot(i: Item): DotKind {
  if (needsYou(i)) return "red";
  if (i.autoRun) return "green";
  if (i.suggestion) return "purple";
  if (i.run?.status === "running") return "amber";
  return "none";
}

export interface OverviewCounts { needYou: number; focus: number; backlog: number; newSinceSync: number; suggestions: number }
export function overviewCounts(items: Item[]): OverviewCounts {
  const v = items.filter(isVisible);
  return {
    needYou: v.filter(needsYou).length,
    focus: v.filter(i => i.lane === "focus").length,
    backlog: v.filter(i => i.lane === "backlog").length,
    newSinceSync: v.filter(i => i.isNew).length,
    suggestions: v.filter(i => i.suggestion).length,
  };
}

/** The current unfinished check, if any (latest by start). */
export function currentCheck(checks: InflowCheck[]): InflowCheck | undefined {
  return [...checks].filter(c => !c.finishedAt).sort((a, b) => b.startedAt - a.startedAt)[0];
}
export function lastFinishedCheck(checks: InflowCheck[]): InflowCheck | undefined {
  return [...checks].filter(c => c.finishedAt).sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))[0];
}

/** Items the Overview shows: processed, live, from an active source. */
export const overviewItems = (state: ScoutState): Item[] => state.items.items.filter(i => isVisible(i) && fromActiveSource(state, i));

/** Unprocessed (new / to_check) items from active sources that the current unfinished check has not decided yet: exactly the Inflow check's open set. */
export function uncheckedItems(state: ScoutState): Item[] {
  const decided = new Set((currentCheck(state.checks.checks)?.decisions ?? []).map(d => d.itemId));
  return state.items.items.filter(i => isUnprocessed(i) && fromActiveSource(state, i) && !decided.has(i.id));
}

/** The Overview's "N to check" count: unchecked items (new / to_check) plus pending host proposals for items not already counted. */
export function toCheckCount(state: ScoutState, pending: readonly { item_id: string }[]): number {
  const ids = new Set(uncheckedItems(state).map(i => i.id));
  return ids.size + new Set(pending.map(p => p.item_id).filter(id => !ids.has(id))).size;
}

export function lastLookAt(state: ScoutState): number | undefined {
  const last = lastFinishedCheck(state.checks.checks);
  if (last?.finishedAt) return last.finishedAt;
  return currentCheck(state.checks.checks)?.since;
}

const KIND_ORDER: SourceKind[] = ["gmail", "slack", "calendar", "meet", "zoom", "github", "linear", "discord", "notifications", "other"];
/** "5 inboxes · 2 Slacks · Meet · Zoom · alerts" */
export function sourceSummary(sources: Source[]): string {
  const n = (k: SourceKind) => sources.filter(s => s.kind === k).length;
  const parts: string[] = [];
  for (const k of KIND_ORDER) {
    const c = n(k);
    if (!c) continue;
    switch (k) {
      case "gmail": parts.push(`${c} ${c === 1 ? "inbox" : "inboxes"}`); break;
      case "slack": parts.push(c === 1 ? "Slack" : `${c} Slacks`); break;
      case "calendar": parts.push("Calendar"); break;
      case "meet": parts.push("Meet"); break;
      case "zoom": parts.push("Zoom"); break;
      case "github": parts.push("GitHub"); break;
      case "linear": parts.push("Linear"); break;
      case "discord": parts.push("Discord"); break;
      case "notifications": parts.push("alerts"); break;
      default: parts.push(c === 1 ? "other" : `${c} others`);
    }
  }
  return parts.join(" · ");
}

export function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

export function relTime(ts: number, now: number): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? "yesterday" : `${d} d ago`;
}

export const pluralize = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One inbox on the Overview: its live items grouped into the card's sections, with the counts the card header shows. */
export interface InboxTileModel {
  /** The source id, or `${workspaceId}:no-inbox` for the tile of items that have no inbox. */
  id: string;
  name: string;
  color?: string;
  /** The inbox is switched off: it is not read and its items are not listed. */
  paused: boolean;
  /** True for the "No inbox" tile (manual to-dos and other items that have no source). */
  noInbox: boolean;
  /** The Freddai project this inbox is assigned to, when it still exists. */
  projectName?: string;
  /** Last successful sync of the source, when known. */
  lastSyncedAt?: number;
  syncState?: SyncState;
  /** Full text of the last failed sync, and when it failed (see Source.lastError). */
  lastError?: string;
  lastErrorAt?: number;
  /** Mail kind: judged for staleness (only Gmail inboxes are pulled by the host sync). */
  kind?: Source["kind"];
  /** Fetched mail no bucket owns yet (status "new", no owner): shown as "Unsorted", never hidden behind "All clear". */
  unsorted: Item[];
  unsortedCount: number;
  focus: Item[]; backlog: Item[]; needYou: number; focusTotal: number; backlogTotal: number;
  /** Rows hidden behind the per-section caps, across all sections. */
  more: number;
  /** Needs-you items (pinned first, then newest), capped. */
  needs: Item[];
  /** Items waiting on someone else, capped. */
  waiting: Item[];
  /** Open to-dos, capped. */
  tasks: Item[];
  /** Other live items (handled with a run in progress), capped. */
  running: Item[];
  waitingCount: number;
  taskCount: number;
}
function byRecent(a: Item, b: Item) { return b.receivedAt - a.receivedAt; }
/** Needs-you items first in each lane, then newest. */
function byUrgency(a: Item, b: Item) { return Number(needsYou(b)) - Number(needsYou(a)) || byRecent(a, b); }
/** Pinned first, then newest. */
function byPinned(a: Item, b: Item) { return Number(!!b.pinned) - Number(!!a.pinned) || byRecent(a, b); }
/** Fetched mail nothing has sorted yet: still "new" and owned by no bucket. The Overview lists it per inbox as "Unsorted" (it is off the live rows until a check processes it). */
export const isUnsortedMail = (i: Item) => i.status === "new" && !i.ownerBucketId && i.type === "email";
export const isOpenTask = (i: Item) => i.type === "todo" && i.status !== "done" && i.status !== "ignored" && !(i.data.kind === "todo" && i.data.done);

function inboxTile(head: Pick<InboxTileModel, "id" | "name" | "color" | "paused" | "noInbox" | "lastSyncedAt" | "syncState" | "lastError" | "lastErrorAt" | "kind" | "projectName">, items: Item[], unsortedMail: Item[] = []): InboxTileModel {
  const mine = items.filter(isVisible);
  const focus = mine.filter(i => i.lane === "focus").sort(byUrgency);
  const backlog = mine.filter(i => i.lane === "backlog").sort(byUrgency);
  const shownFocus = focus.slice(0, TILE_FOCUS_CAP);
  const shownBacklog = backlog.slice(0, TILE_BACKLOG_CAP);
  const needsAll = mine.filter(needsYou).sort(byPinned);
  const waitingAll = mine.filter(i => i.status === "waiting").sort(byRecent);
  const tasksAll = mine.filter(i => isOpenTask(i) && !needsYou(i)).sort(byPinned);
  const unsortedAll = [...unsortedMail].sort(byRecent);
  const runningAll = mine.filter(i => !needsYou(i) && i.status !== "waiting" && i.type !== "todo").sort(byRecent);
  const cap = (all: Item[], n: number) => all.slice(0, n);
  const hidden = (all: Item[], n: number) => Math.max(0, all.length - n);
  return {
    ...head, focus: shownFocus, backlog: shownBacklog, needYou: needsAll.length,
    focusTotal: focus.length, backlogTotal: backlog.length,
    unsorted: cap(unsortedAll, TILE_OTHER_CAP), unsortedCount: unsortedAll.length,
    needs: cap(needsAll, TILE_NEEDS_CAP), waiting: cap(waitingAll, TILE_WAITING_CAP), tasks: cap(tasksAll, TILE_TASKS_CAP), running: cap(runningAll, TILE_OTHER_CAP),
    waitingCount: waitingAll.length, taskCount: mine.filter(isOpenTask).length,
    more: hidden(needsAll, TILE_NEEDS_CAP) + hidden(waitingAll, TILE_WAITING_CAP) + hidden(tasksAll, TILE_TASKS_CAP) + hidden(runningAll, TILE_OTHER_CAP) + hidden(unsortedAll, TILE_OTHER_CAP),
  };
}

/** True when the card has no rows to show in any section. */
export const tileIsEmpty = (t: InboxTileModel) => !t.needs.length && !t.waiting.length && !t.tasks.length && !t.running.length && !t.unsorted.length;

/** Plain-text excerpt of a note's markdown: syntax stripped, whitespace collapsed, cut to `max` characters with an ellipsis. */
export function noteExcerpt(markdown: string, max = 160): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^\s*([-*_])(?:\s*\1){2,}\s*$/gm, " ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/([*_~])(.*?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
}

export interface OverviewTotals { needYou: number; waiting: number; tasks: number; unreadNotes: number }
/** The summary strip: totals over every card (listed sources and the "No inbox" tiles) plus unread notes. */
export function overviewTotals(sections: DashboardSection[], notes: readonly Note[]): OverviewTotals {
  const tiles = sections.flatMap(s => s.tiles);
  return {
    needYou: tiles.reduce((n, t) => n + t.needYou, 0),
    waiting: tiles.reduce((n, t) => n + t.waitingCount, 0),
    tasks: tiles.reduce((n, t) => n + t.taskCount, 0),
    unreadNotes: notes.filter(isNoteUnread).length,
  };
}

export function tileSummary(t: InboxTileModel): string {
  if (t.paused) return "paused";
  const parts: string[] = [];
  if (t.needYou) parts.push(`${t.needYou} ${t.needYou === 1 ? "needs" : "need"} you`);
  if (t.backlogTotal) parts.push(`${t.backlogTotal} in backlog`);
  if (!parts.length) parts.push(t.focusTotal ? `${t.focusTotal} in focus` : "all clear");
  return parts.join(" · ");
}

/** Section id of inboxes (and items) that are not in a workspace yet. */
export const UNASSIGNED_SECTION_ID = "__unassigned__";

export interface DashboardSection {
  /** The workspace id, or UNASSIGNED_SECTION_ID. */
  id: string;
  name: string;
  color?: string;
  /** True for the "Unassigned" section: its inboxes need a workspace. */
  unassigned: boolean;
  /** True for the "Other projects" section: inboxes assigned to a Freddai project that belongs to no workspace. Not a drop target. */
  noWorkspace?: boolean;
  tiles: InboxTileModel[];
  needYou: number;
  lastSyncedAt?: number;
}

/**
 * The Overview's sections: one per workspace (by `order`), each holding one tile per inbox in it (non-removed sources whose `workspaceId` is
 * that workspace), then a final "Unassigned" section. A tile shows the live items of that inbox (items with its `sourceId`); a paused inbox is
 * shown as paused. Items with no source (manual to-dos) go to a "No inbox" tile of their workspace, only when there are such items.
 * Workspaces are Freddai's (`state.items.workspaces` is the view of them). An inbox assigned to a Freddai project that belongs to no workspace
 * sits in an "Other projects" section; its card names the project. Unassigned holds inboxes without a workspace or project (or pointing at
 * ones that do not exist) and sourceless items in an unknown workspace.
 */
export function dashboardSections(state: ScoutState, projects?: readonly ScoutProject[]): DashboardSection[] {
  const shown = overviewItems(state);
  const sources = listedSources(state.items.sources);
  const sourceIds = new Set(state.items.sources.map(s => s.id));
  const workspaces = [...state.items.workspaces].sort((a, b) => a.order - b.order);
  const wsIds = new Set(workspaces.map(w => w.id));
  const projectOf = (s: Source) => resolveAssignment(s, workspaces, projects).project?.name;
  const tileOf = (s: Source, color?: string) => inboxTile({ id: s.id, name: inboxName(s), color, projectName: projectOf(s), paused: !!s.paused, noInbox: false, lastSyncedAt: s.lastSyncedAt, syncState: s.syncState, lastError: s.lastError, lastErrorAt: s.lastErrorAt, kind: s.kind }, state.items.items.filter(i => i.sourceId === s.id && !s.paused && shown.includes(i)), state.items.items.filter(i => i.sourceId === s.id && !s.paused && isUnsortedMail(i)));
  const section = (id: string, name: string, tiles: InboxTileModel[], unassigned: boolean, color?: string, noWorkspace?: boolean): DashboardSection => {
    const synced = sources.filter(s => typeof s.lastSyncedAt === "number" && tiles.some(t => t.id === s.id)).map(s => s.lastSyncedAt!);
    return { id, name, color, unassigned, ...(noWorkspace ? { noWorkspace } : {}), tiles, needYou: tiles.reduce((n, t) => n + t.needYou, 0), lastSyncedAt: synced.length ? Math.max(...synced) : undefined };
  };
  const noInboxItems = (inWorkspace: (workspaceId: string) => boolean) => shown.filter(i => !sourceIds.has(i.sourceId) && inWorkspace(i.workspaceId));
  const out = workspaces.map(w => {
    const tiles = sources.filter(s => s.workspaceId === w.id).map(s => tileOf(s, w.color));
    const loose = noInboxItems(id => id === w.id);
    if (loose.length) tiles.push(inboxTile({ id: `${w.id}:no-inbox`, name: "No inbox", color: w.color, paused: false, noInbox: true }, loose));
    return section(w.id, w.name, tiles, false, w.color);
  });
  const unplaced = sources.filter(s => !s.workspaceId || !wsIds.has(s.workspaceId));
  const projectOnly = unplaced.filter(s => projectOf(s));
  if (projectOnly.length) out.push(section(NO_PROJECT_SECTION_ID, NO_WORKSPACE_PROJECTS_LABEL, projectOnly.map(s => tileOf(s)), false, undefined, true));
  const unassignedTiles = unplaced.filter(s => !projectOf(s)).map(s => tileOf(s));
  const looseUnknown = noInboxItems(id => !wsIds.has(id));
  if (looseUnknown.length) unassignedTiles.push(inboxTile({ id: `${UNASSIGNED_SECTION_ID}:no-inbox`, name: "No inbox", paused: false, noInbox: true }, looseUnknown));
  if (unassignedTiles.length) out.push(section(UNASSIGNED_SECTION_ID, "Unassigned", unassignedTiles, true));
  return out;
}

export const TYPE_LABEL: Record<ItemType, string> = {
  email: "Email", email_draft: "Email draft", slack: "Slack", event: "Event", meeting: "Meeting", todo: "To-do",
  code: "Code", note: "Note", contact: "Contact", notification: "Notification",
};

export function sourceById(state: ScoutState, id: string): Source | undefined { return state.items.sources.find(s => s.id === id); }
