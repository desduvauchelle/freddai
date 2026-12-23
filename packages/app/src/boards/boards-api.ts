/** Boards: agent-authored HTML documents. Host methods share one contract on the Mac (Tauri commands) and the companion (composer operations). */
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { boardsListReceivedDetail, boardsListSignature } from "../mobile/boards-diagnostics";

export type BoardScope = { kind: "global" } | { kind: "workspace"; id: string } | { kind: "project"; id: string };
export type BoardRefreshError = { at: number; reason: string; thread?: string | null; runId?: string | null };
export type BoardRefresh = {
  instructions: string; project: string; cron: string | null; timezone: string | null; scheduleId: string | null;
  lastReportAt: number | null; error: BoardRefreshError | null;
  /** The user let this board's refresh runs start without asking for approval (a per-board grant for `project`; only the user sets it). */
  unattended: boolean; unattendedGrantedAt?: number | null;
  /** Why refresh runs will still ask for approval although the grant is on by default (set by the host's schedule sync). */
  unattendedBlocked?: string | null;
};
export type BoardVersion = { version: number; at: number; bytes: number; hash: string; note?: string | null };
export type BoardStatus = "ok" | "refreshing" | "failed";
export type BoardStatusDetail = { reason?: string; at?: number; thread?: string | null; since?: number; /** The run is stopped on an approval or a question and the board is not unattended. */ needsApproval?: boolean };
/** One refresh run of a board (a thread started by its schedule), newest first, at most 20 per board. */
export type BoardThread = { id: string; title: string; status: string; updated: number; needsYou: boolean };
export type BoardMeta = {
  id: string; title: string; description?: string | null; scope: BoardScope; scopeLabel: string; archived: boolean;
  version: number; bytes: number; hash: string;
  /** Epoch ms. `updatedAt` is when the content last changed. */
  createdAt: number; updatedAt: number;
  /** Last time the content was confirmed current. */
  checkedAt: number;
  refresh: BoardRefresh | null;
  /** Oldest first, max 10. */
  versions: BoardVersion[];
  status: BoardStatus; statusDetail: BoardStatusDetail | null;
  nextRefreshAt: number | null; refreshable: boolean;
  /** Epoch ms the user last opened or manually refreshed the board. */
  lastViewedAt: number;
  /** Epoch ms a scheduled refresh was skipped because nobody opened the board for 24h; 0 = none. */
  idleSkippedAt: number;
  /** Scheduled refreshes are paused until the board is opened again (`nextRefreshAt` is null then). */
  idlePaused: boolean;
  /** `freddai://board/<id>` */
  link: string;
  /** The board's refresh-run threads, newest first. Absent on hosts that predate them. */
  threads?: BoardThread[];
  /** Pinned to the desktop Home dashboard as a live widget. Absent = not pinned. */
  dashboard?: BoardDashboardPin;
};
export type BoardWidgetSize = "small" | "medium" | "large";
export type BoardDashboardPin = { size: BoardWidgetSize; /** ISO timestamp of the first pin; a resize keeps it. */ pinnedAt: string };
export type BoardAction = "archive" | "unarchive" | "delete" | "rollback" | "allow_unattended" | "require_approval" | "pin_dashboard" | "unpin_dashboard";

/** The storage operations a board can ask for through `window.freddai`; the host method `boards_data` implements them per board. */
export const BOARD_DATA_OPS = ["get", "set", "delete", "list", "sql", "file_save", "file_load", "file_list", "file_delete", "usage"] as const;
export type BoardDataOp = typeof BOARD_DATA_OPS[number];

export type BoardGetOptions = { viewed?: boolean };
/** True only while the user can actually see this window: visible and focused. A background window must not keep a board alive. */
export const userIsLooking = (): boolean => document.visibilityState === "visible" && document.hasFocus();

export type BoardsClient = {
  list(options?: { includeArchived?: boolean }): Promise<{ boards: BoardMeta[]; revision: number }>;
  /** `viewed: true` tells the host the user is looking at the board (resumes a paused refresh). Reads that are not the user looking must pass false or omit it. */
  get(id: string, versionOrOptions?: number | BoardGetOptions, options?: BoardGetOptions): Promise<{ board: BoardMeta; html: string }>;
  /** Rejects with the host's message when the board has no refresh instructions or one is already running. */
  refresh(id: string): Promise<{ board: BoardMeta }>;
  action(id: string, action: BoardAction, version?: number): Promise<{ board: BoardMeta } | { deleted: true }>;
  /** Pins the board to Home as a widget; pinning again with another size resizes it. Rejects for archived boards. */
  pinToDashboard(id: string, size?: BoardWidgetSize): Promise<{ board: BoardMeta }>;
  unpinFromDashboard(id: string): Promise<{ board: BoardMeta }>;
  /** Moves the board to another scope (host method `boards_set_scope`). Rejects with the host's message for an unknown workspace or project. */
  setScope(id: string, scope: BoardScope): Promise<{ board: BoardMeta }>;
  /** One storage operation for this board's own data (host method `boards_data`, params `{ id, op, ...args }`). Rejects with the host's readable message. */
  data(id: string, op: BoardDataOp, args?: Record<string, unknown>): Promise<unknown>;
};

export const errorText = (e: unknown): string => e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e);
/** Hosts that predate Boards reject the command by name. */
export const isUnavailableError = (e: unknown) => /unknown (host|desktop) command/i.test(errorText(e));

/** Builds a client over any command transport (Tauri invoke on the Mac, composer operations on the phone). */
export function createBoardsClient(call: <T>(name: string, params: Record<string, unknown>) => Promise<T>): BoardsClient {
  return {
    list: options => call("boards_list", options?.includeArchived === undefined ? {} : { includeArchived: options.includeArchived }),
    get: (id, versionOrOptions, options) => {
      const version = typeof versionOrOptions === "number" ? versionOrOptions : undefined;
      const viewed = (typeof versionOrOptions === "object" ? versionOrOptions : options)?.viewed;
      return call("boards_get", { id, ...(version === undefined ? {} : { version }), ...(viewed === undefined ? {} : { viewed }) });
    },
    refresh: id => call("boards_refresh", { id }),
    action: (id, action, version) => call("boards_action", version === undefined ? { id, action } : { id, action, version }),
    pinToDashboard: (id, size) => call("boards_action", size === undefined ? { id, action: "pin_dashboard" } : { id, action: "pin_dashboard", size }),
    unpinFromDashboard: id => call("boards_action", { id, action: "unpin_dashboard" }),
    setScope: (id, scope) => call("boards_set_scope", { id, scope }),
    data: (id, op, args) => call("boards_data", { ...args, id, op }),
  };
}
export const desktopBoardsClient: BoardsClient = createBoardsClient((name, params) => invoke(name, params));
/** Mac only: opens (or focuses) the board's own window, which shows nothing but the board. Rejects with the host's message, e.g. when the board no longer exists. */
export const openBoardWindow = (board: string): Promise<void> => invoke("open_board_window", { board });

export type BoardsState = {
  boards: BoardMeta[];
  /** The last list failure, shown inline with Retry; cleared by the next successful load. */
  error: string | null;
  loaded: boolean;
  /** Epoch ms of the last list the host answered successfully; null until one has. Failures and an unavailable host leave it unchanged. */
  loadedAt: number | null;
  /** True when the host does not know Boards (older Mac). Surfaces hide. */
  unavailable: boolean;
  reload: () => Promise<void>;
};
export const POLL_ACTIVE_MS = 5000, POLL_REFRESHING_MS = 2000, POLL_IDLE_MS = 30000;
/** While the host does not know Boards we retry slowly, so the surface comes back by itself once the Mac finishes updating. */
export const POLL_UNAVAILABLE_MS = 60000;
export const BOARDS_UNAVAILABLE_EVENT = "boards.unavailable_stale_host";
export const BOARDS_UNAVAILABLE_NOTICE = "Boards are unavailable until Freddai finishes updating. Restart Freddai on your Mac to see them.";
export type BoardsLog = (event: string, detail?: Record<string, unknown>) => void;

/** Loads the board list and keeps it fresh: 5 s while a Boards surface is visible, 2 s while a board is refreshing, slowly otherwise. */
export function useBoards(client: BoardsClient | undefined, { active, log }: { active: boolean; /** Structured sink for named events (the companion forwards them to the Mac's log); defaults to a console warning that carries the event name. */ log?: BoardsLog }): BoardsState {
  const [boards, setBoards] = useState<BoardMeta[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const refreshing = boards.some(p => p.status === "refreshing");
  const seq = useRef(0);
  const loggedStale = useRef(false);
  const loggedListSignature = useRef("");
  const logRef = useRef(log);
  logRef.current = log;
  const load = useCallback(async () => {
    if (!client) return;
    const mine = ++seq.current;
    try {
      const result = await client.list({ includeArchived: true });
      if (mine !== seq.current) return;
      { // Diagnostics: log the received list once per change (not per poll).
        const list = result?.boards ?? [], signature = boardsListSignature(list, result?.revision);
        if (logRef.current && signature !== loggedListSignature.current) { loggedListSignature.current = signature; logRef.current("boards.list_received", boardsListReceivedDetail(list, result?.revision)); }
      }
      setBoards(result?.boards ?? []); setError(null); setLoaded(true); setLoadedAt(Date.now()); setUnavailable(false); loggedStale.current = false;
    } catch (e) {
      if (mine !== seq.current) return;
      if (isUnavailableError(e)) {
        if (!loggedStale.current) {
          loggedStale.current = true;
          const detail = { error: errorText(e) };
          if (logRef.current) logRef.current(BOARDS_UNAVAILABLE_EVENT, detail);
          else console.warn(`[boards] ${BOARDS_UNAVAILABLE_EVENT}: the host does not know Boards; hiding Boards until it updates`, detail);
        }
        setBoards([]); setError(null); setUnavailable(true); setLoaded(true); return;
      }
      console.warn("[boards] could not load the board list", e);
      logRef.current?.("boards.list_failed", { error: errorText(e).slice(0, 300) });
      setError(errorText(e)); setLoaded(true);
    }
  }, [client]);
  useEffect(() => { loggedStale.current = false; setUnavailable(false); }, [client]);
  useEffect(() => { if (client) void load(); }, [client, load]);
  useEffect(() => {
    if (!client) return;
    const delay = unavailable ? POLL_UNAVAILABLE_MS : refreshing ? POLL_REFRESHING_MS : active ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    const timer = setInterval(() => { if (!document.hidden) void load(); }, delay);
    return () => clearInterval(timer);
  }, [client, load, active, refreshing, unavailable]);
  return { boards, error, loaded, loadedAt, unavailable, reload: load };
}

/** The companion shows Boards only when this build can reach the Mac's board operations AND the Mac reports the capability. */
export const companionBoardsAvailable = (client: { boards?: BoardsClient }, snapshot: { hostCapabilities?: { boards?: boolean } }): boolean =>
  !!client.boards && snapshot.hostCapabilities?.boards === true;
