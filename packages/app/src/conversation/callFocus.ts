/**
 * Focus-aware Master Chief calls: which thread a calling device has on screen, so "this one" can be resolved by the host.
 * Pure (no React, no Tauri): the desktop window and the phone each compute a `CallFocus`; the call controller snapshots it when the
 * user starts speaking and sends the wire form with the utterance.
 */
import { nativePlatform } from "../mobile/native-platform";

export type CallFocusState = "thread" | "project" | "none";
export type CallFocusReason = "home" | "app_inactive" | "board" | "commander" | "no_window" | "unknown";
export type CallSurface = "mac-main" | "mac-popout" | "iphone" | "ipad" | "android" | "satellite";

/** Titles are clipped so one huge title cannot bloat every call message. */
export const FOCUS_TITLE_LIMIT = 200;
/** Clips by code point (never splits a surrogate pair), so the Rust side counts the same 200 characters. */
const clip = (value: unknown): string | null => {
  if (typeof value !== "string" || !value) return null;
  if (value.length <= FOCUS_TITLE_LIMIT) return value;
  const chars = Array.from(value);
  return chars.length > FOCUS_TITLE_LIMIT ? chars.slice(0, FOCUS_TITLE_LIMIT).join("") : value;
};
/** Rust rejects empty strings: an empty title is reported as this. */
const UNTITLED = "Untitled thread";
const id = (value: unknown): string | null => typeof value === "string" && value ? value : null;

export type FocusThread = { threadId: string; threadTitle: string };
/** What a device shows (camelCase, in memory). `surface` / `capturedAtMs` are filled by whoever knows them. */
export type CallFocus = {
  state: CallFocusState;
  reason: CallFocusReason | null;
  threadId: string | null; threadTitle: string | null;
  projectId: string | null; projectName: string | null;
  alsoVisible: FocusThread[];
  surface?: CallSurface;
  capturedAtMs?: number;
};

export type CallFocusTarget = { state: CallFocusState; thread_id: string | null; thread_title: string | null; project_id: string | null; project_name: string | null };
/** The JSON that crosses the wire (snake_case); `changed_to` and `captured_at_ms` exist only on an utterance snapshot. */
export type CallFocusWire = {
  window_token?: string;
  state: CallFocusState; reason: CallFocusReason | null;
  thread_id: string | null; thread_title: string | null; project_id: string | null; project_name: string | null;
  also_visible: { thread_id: string; thread_title: string }[];
  surface: CallSurface; captured_at_ms: number; changed_to: CallFocusTarget | null;
};
/** What a desktop window reports with `call_focus_report` (Rust adds surface and time). */
export type CallFocusReport = Omit<CallFocusWire, "surface" | "captured_at_ms" | "changed_to">;

const STATES: CallFocusState[] = ["thread", "project", "none"];
const REASONS: CallFocusReason[] = ["home", "app_inactive", "board", "commander", "no_window", "unknown"];
const SURFACES: CallSurface[] = ["mac-main", "mac-popout", "iphone", "ipad", "android", "satellite"];

export const noFocus = (reason: CallFocusReason): CallFocus => ({ state: "none", reason, threadId: null, threadTitle: null, projectId: null, projectName: null, alsoVisible: [] });
export const UNKNOWN_FOCUS: CallFocus = noFocus("unknown");

/** Same thing "this one" would mean: same state, thread and project (titles and reasons do not matter). */
export function sameTarget(a: CallFocus | null | undefined, b: CallFocus | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.state === b.state && a.threadId === b.threadId && a.projectId === b.projectId;
}

/** Whole-value equality for "skip identical reports". */
export function sameFocus(a: CallFocus | null | undefined, b: CallFocus | null | undefined): boolean {
  if (!a || !b) return a === b;
  return sameTarget(a, b) && a.reason === b.reason && a.threadTitle === b.threadTitle && a.projectName === b.projectName && a.surface === b.surface
    && a.alsoVisible.length === b.alsoVisible.length && a.alsoVisible.every((x, i) => x.threadId === b.alsoVisible[i].threadId && x.threadTitle === b.alsoVisible[i].threadTitle);
}

const target = (f: CallFocus): CallFocusTarget => ({ state: f.state, thread_id: f.threadId, thread_title: clip(f.threadTitle), project_id: f.projectId, project_name: clip(f.projectName) });

/** In-memory focus -> wire object. `extra` adds the utterance-only fields. */
export function toWire(focus: CallFocus, extra: { surface?: CallSurface; capturedAtMs?: number; changedTo?: CallFocus | null } = {}): CallFocusWire {
  return {
    state: focus.state, reason: focus.state === "none" ? focus.reason ?? "unknown" : focus.reason,
    thread_id: focus.threadId, thread_title: clip(focus.threadTitle), project_id: focus.projectId, project_name: clip(focus.projectName),
    also_visible: focus.alsoVisible.map(x => ({ thread_id: x.threadId, thread_title: clip(x.threadTitle) ?? UNTITLED })),
    surface: extra.surface ?? focus.surface ?? "mac-main", captured_at_ms: extra.capturedAtMs ?? focus.capturedAtMs ?? Date.now(),
    changed_to: extra.changedTo ? target(extra.changedTo) : null,
  };
}

/** The `call_focus_report` argument: the wire object without surface, time and change. */
export function toReport(focus: CallFocus): CallFocusReport {
  const { surface: _s, captured_at_ms: _t, changed_to: _c, ...rest } = toWire(focus);
  return rest;
}

/** Validates and normalises an incoming payload (a Tauri event or command result). Anything that is not a focus object becomes `none/unknown`. */
export function fromWire(payload: unknown): CallFocus {
  if (!payload || typeof payload !== "object") return UNKNOWN_FOCUS;
  const p = payload as Record<string, unknown>;
  const state = STATES.find(s => s === p.state);
  if (!state) return UNKNOWN_FOCUS;
  const reason = REASONS.find(r => r === p.reason) ?? null;
  const also = Array.isArray(p.also_visible) ? p.also_visible.flatMap((x): FocusThread[] => {
    const o = x as Record<string, unknown> | null;
    const threadId = id(o?.thread_id);
    return threadId ? [{ threadId, threadTitle: clip(o?.thread_title) ?? UNTITLED }] : [];
  }) : [];
  const out: CallFocus = { state, reason: state === "none" ? reason ?? "unknown" : reason, threadId: id(p.thread_id), threadTitle: clip(p.thread_title), projectId: id(p.project_id), projectName: clip(p.project_name), alsoVisible: also };
  if (state === "thread" && !out.threadId) return UNKNOWN_FOCUS;
  if (state === "project" && !out.projectId) return UNKNOWN_FOCUS;
  const surface = SURFACES.find(s => s === p.surface);
  if (surface) out.surface = surface;
  if (typeof p.captured_at_ms === "number" && Number.isFinite(p.captured_at_ms)) out.capturedAtMs = p.captured_at_ms;
  return out;
}

/**
 * The wire object for one utterance: the top level is what was on screen when the user STARTED speaking; `changed_to` is set only when
 * what is on screen at send time (`end`) points somewhere else.
 */
export function snapshotForUtterance(start: CallFocus, end: CallFocus | null | undefined): CallFocusWire {
  return toWire(start, { changedTo: end && !sameTarget(start, end) ? end : null });
}

// ---------------------------------------------------------------- desktop

type SessionLike = { id: string; title?: string | null; project: string };
type ProjectLike = { id: string; name: string; kind?: string | null };
type SplitLike = { split: boolean; left: string; right: string; focus: "left" | "right" };
type PaneLike = { kind: string; projectId?: string } | null;

export type DesktopWindowFocusInput = {
  sessions: readonly SessionLike[];
  projects: readonly ProjectLike[];
  view: SplitLike;
  /** The split layout is really showing two panes (split on and not a narrow window). */
  splitActive: boolean;
  threadSheet: string | null;
  home: boolean;
  commanderOpen: boolean;
  managerOpen: string | null;
  projectSheet: string | null;
  boardSheet: boolean;
  pane: PaneLike;
  scheduleView: boolean;
  /** Any full-page dialog (settings, accounts, new thread...). */
  dialog: string | null;
};

/** Master Chief and project managers: their threads are never "this one". */
export const isChiefProject = (project: ProjectLike | undefined) => project?.kind === "commander" || project?.kind === "manager";

/**
 * What ONE desktop window shows.
 *
 * | on screen                                            | focus                                   |
 * | thread sheet open                                    | that thread (sheet wins over the page)  |
 * | thread page (home/dialog/pane/schedule not covering) | focused pane's thread; split -> other pane in also_visible |
 * | Master Chief panel / manager open over a thread      | the underlying thread (panel never steals focus) |
 * | a Master Chief / manager thread itself               | none / commander                        |
 * | thread id no longer in sessions (deleted/archived)   | treated as no thread                    |
 * | no thread, project sheet or project pane             | project                                 |
 * | no thread, board sheet or boards pane                | none / board                            |
 * | no thread, Master Chief / manager panel              | none / commander                        |
 * | no thread otherwise (home, settings, schedule, git)  | none / home                             |
 */
export function desktopWindowFocus(input: DesktopWindowFocusInput): CallFocus {
  const { sessions, projects } = input;
  const session = (threadId: string | null | undefined) => threadId ? sessions.find(t => t.id === threadId) : undefined;
  const mainCovered = !!input.dialog || !!input.pane || input.scheduleView || input.boardSheet || !!input.projectSheet;
  const pageThread = input.home || mainCovered ? null : input.view[input.view.focus] || null;
  const shown = session(input.threadSheet) ? input.threadSheet : session(pageThread) ? pageThread : null;
  const thread = session(shown);
  if (thread) {
    const project = projects.find(p => p.id === thread.project);
    if (isChiefProject(project)) return noFocus("commander");
    const also: FocusThread[] = [];
    if (input.splitActive && !input.threadSheet && !input.home && !mainCovered) {
      const otherId = input.view[input.view.focus === "left" ? "right" : "left"];
      const other = otherId && otherId !== thread.id ? session(otherId) : undefined;
      if (other && !isChiefProject(projects.find(p => p.id === other.project))) also.push({ threadId: other.id, threadTitle: clip(other.title) ?? UNTITLED });
    }
    return { state: "thread", reason: null, threadId: thread.id, threadTitle: clip(thread.title), projectId: thread.project || null, projectName: clip(project?.name), alsoVisible: also };
  }
  const projectId = input.projectSheet ?? (input.pane?.kind === "project" ? input.pane.projectId ?? null : null);
  const project = projectId ? projects.find(p => p.id === projectId) : undefined;
  if (project && !isChiefProject(project)) return { state: "project", reason: null, threadId: null, threadTitle: null, projectId: project.id, projectName: clip(project.name), alsoVisible: [] };
  if (input.boardSheet || input.pane?.kind === "boards") return noFocus("board");
  if (input.commanderOpen || input.managerOpen) return noFocus("commander");
  return noFocus("home");
}

// ---------------------------------------------------------------- mobile

export type MobileFocusInput = {
  sessions: readonly SessionLike[];
  projects: readonly ProjectLike[];
  screen: string;
  /** The thread of the conversation screen (also the one inside a thread sheet). */
  selected: string | null;
  /** Project sheet: the project, and the thread opened inside it, if any. */
  projectSheet: { project: string; thread: string | null } | null;
  surface: CallSurface;
  /** `document.visibilityState === "visible"`. */
  visible: boolean;
};

/**
 * What the phone/tablet shows. The call UI and sheets layered above a thread never change it.
 *
 * | app not visible                                | none / app_inactive                  |
 * | project sheet with a thread open               | that thread                          |
 * | conversation screen (page or sheet)            | that thread (a Master Chief thread -> none / commander) |
 * | project list (screen 'project' / project sheet)| project                              |
 * | boards                                         | none / board                         |
 * | dashboard, thread list, new thread, others     | none / home                          |
 */
export function mobileFocus(input: MobileFocusInput): CallFocus {
  const withSurface = (f: CallFocus): CallFocus => ({ ...f, surface: input.surface });
  if (!input.visible) return withSurface(noFocus("app_inactive"));
  const { sessions, projects } = input;
  const threadId = input.projectSheet?.thread ?? (input.screen === "conversation" ? input.selected : null);
  const thread = threadId ? sessions.find(t => t.id === threadId) : undefined;
  if (thread) {
    const project = projects.find(p => p.id === thread.project);
    if (isChiefProject(project)) return withSurface(noFocus("commander"));
    return withSurface({ state: "thread", reason: null, threadId: thread.id, threadTitle: clip(thread.title), projectId: thread.project || null, projectName: clip(project?.name), alsoVisible: [] });
  }
  const projectId = input.projectSheet?.project;
  const project = projectId ? projects.find(p => p.id === projectId) : undefined;
  if (project && !isChiefProject(project)) return withSurface({ state: "project", reason: null, threadId: null, threadTitle: null, projectId: project.id, projectName: clip(project.name), alsoVisible: [] });
  if (input.screen === "boards") return withSurface(noFocus("board"));
  return withSurface(noFocus("home"));
}

/** Which phone surface this is. iOS is told by the native shell; there is no iPhone/iPad flag, so the shorter screen edge decides. */
export function detectMobileSurface(): CallSurface {
  if (nativePlatform() === "ios") {
    const short = typeof screen !== "undefined" ? Math.min(screen.width || 0, screen.height || 0) : 0;
    return short >= 700 ? "ipad" : "iphone";
  }
  if (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)) return "android";
  const short = typeof screen !== "undefined" ? Math.min(screen.width || 0, screen.height || 0) : 0;
  return short >= 700 ? "ipad" : "iphone";
}

// ---------------------------------------------------------------- chip

/** What the "this one" chip shows. Plain values so the iOS native shell can mirror it later. */
export type CallFocusChipState = { label: string; state: "thread" | "project" | "none" | "unavailable"; locked: boolean; title?: string; projectName?: string | null };
export const CHIP_MAX_CHARS = 28;
export const truncateLabel = (text: string, max = CHIP_MAX_CHARS) => text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** `focus` null with `unavailable` set means the focus could not be read (Tauri failure): it is shown, never hidden. */
export function callFocusChipState(focus: CallFocus | null, locked = false, unavailable = false): CallFocusChipState {
  if (unavailable || focus?.reason === "unknown") return { label: "Focus unavailable", state: "unavailable", locked, title: "Master Chief cannot tell which thread is on screen" };
  if (!focus) return { label: "No thread in focus", state: "none", locked };
  if (focus.state === "thread" && focus.alsoVisible.length) {
    const titles = [focus.threadTitle ?? UNTITLED, ...focus.alsoVisible.map(t => t.threadTitle)];
    return { label: `${titles.length} threads visible`, state: "thread", locked, title: `Name the thread you mean — ${titles.join(", ")}` };
  }
  if (focus.state === "thread" && focus.threadTitle) return { label: truncateLabel(focus.threadTitle), state: "thread", locked, title: `Master Chief will treat “${focus.threadTitle}” as “this one”` };
  if (focus.state === "project" && focus.projectName) return { label: truncateLabel(focus.projectName), state: "project", locked, projectName: focus.projectName, title: `Master Chief will treat the project “${focus.projectName}” as “this one”` };
  if (focus.state === "thread") return { label: "Untitled thread", state: "thread", locked, title: "Master Chief will treat the open thread as “this one”" };
  return { label: focus.reason === "app_inactive" ? "Freddai not in front" : "No thread in focus", state: "none", locked };
}

/** The `focus` option for a host send: only on call sends, and only when the call took a snapshot. */
export const focusSendOptions = (call: boolean, options?: { focus?: CallFocusWire }): { focus?: CallFocusWire } => call && options?.focus ? { focus: options.focus } : {};

/** The flat native fields for a call's focus chip; `{}` (nothing sent, native hides the chip) when the call has none or is over. Lives here (not native-shell) so tests that mock native-shell need no extra export. */
export function nativeFocusFields(call: { active?: boolean; focusChip?: { label: string; state: string; locked: boolean } | null } | null | undefined): { focusLabel?: string; focusState?: string; focusLocked?: boolean } {
  const chip = call?.active ? call.focusChip : null;
  return chip ? { focusLabel: chip.label, focusState: chip.state, focusLocked: chip.locked } : {};
}
