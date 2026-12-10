import { useCallback, useEffect, useRef, useState } from "react";
import { useVisiblePoll } from "../../hooks/use-visible-poll";
import { commanderApi, type ActivityEntry, type CommanderState, type Proposal, type Todo } from "./api";
import { COMMANDER_SCOPE, scopeProjectId, type ChiefScope } from "./scope";

export const POLL_MS = 3000;
export const ACTIVITY_LIMIT = 200;
export type CommanderData = {
  state: CommanderState | null; proposals: Proposal[]; todos: Todo[];
  /** Newest first. Only fetched while `activity` is on (the Activity tab is visible). */
  activity: ActivityEntry[]; activityError: string;
  /** False only for a manager scope whose manager has not been created yet (`state === null` after the first load). Always true for the commander. */
  exists: boolean;
  /** Loud: the last refresh failure, or "" when healthy. */
  error: string; loaded: boolean; refresh: () => Promise<void>;
  /** Creates the manager if needed (idempotent) and refreshes. Rejects loudly; a no-op returning the state for the commander scope. */
  ensure: () => Promise<CommanderState | null>;
};

/**
 * Polls state, proposals and to-dos every 3s while mounted, for the global Master Chief (default) or one project's manager.
 * A manager that does not exist yet is not an error: `state` is null and `exists` is false.
 * Failures set `error` (never swallowed) and clear on the next success.
 */
export function useCommander({ scope = COMMANDER_SCOPE, todos: wantTodos = true, activity: wantActivity = false, interval = POLL_MS, enabled = true }:
  { scope?: ChiefScope; todos?: boolean; /** Poll the activity log (set while the Activity tab is visible). */ activity?: boolean; interval?: number; enabled?: boolean } = {}): CommanderData {
  const project = scopeProjectId(scope);
  const [state, setState] = useState<CommanderState | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]), [activityError, setActivityError] = useState("");
  const [error, setError] = useState(""), [loaded, setLoaded] = useState(false);
  const alive = useRef(true), busy = useRef(false), current = useRef(project);
  current.current = project;
  const again = useRef(false), inflight = useRef<Promise<void>>(Promise.resolve());
  // A refresh asked for while one is in flight (e.g. right after a launch) reruns once the first finishes, and resolves only then.
  const refresh = useCallback((): Promise<void> => {
    if (busy.current) { again.current = true; return inflight.current; }
    busy.current = true;
    inflight.current = (async () => { do { again.current = false; await refreshOnce(); } while (again.current && alive.current); busy.current = false; if (alive.current) setLoaded(true); })();
    return inflight.current;
  }, [project, wantTodos, wantActivity]); // eslint-disable-line react-hooks/exhaustive-deps
  const refreshOnce = useCallback(async () => {
    const mine = project, fresh = () => alive.current && current.current === mine;
    try {
      try {
        const [s, p, t] = await Promise.all([commanderApi.state(mine), commanderApi.proposals(mine), wantTodos ? commanderApi.todos(mine) : Promise.resolve(null)]);
        if (fresh()) { setState(s ?? null); setProposals(p ?? []); if (t) setTodos(t); setError(""); }
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        console.error("[commander] refresh failed", text);
        if (fresh()) setError(text);
      }
      if (wantActivity) {
        try {
          const rows = await commanderApi.activity({ project: mine, limit: ACTIVITY_LIMIT });
          if (fresh()) { setActivity(rows ?? []); setActivityError(""); }
        } catch (e) {
          const text = e instanceof Error ? e.message : String(e);
          console.error("[commander] activity refresh failed", text);
          if (fresh()) setActivityError(text);
        }
      }
    } finally { /* busy is cleared by `refresh` */ }
  }, [project, wantTodos, wantActivity]);
  // A different scope starts clean so one project's data never shows under another.
  useEffect(() => { setState(null); setProposals([]); setTodos([]); setActivity([]); setError(""); setActivityError(""); setLoaded(false); busy.current = false; }, [project]);
  useEffect(() => {
    alive.current = true;
    if (!enabled) return () => { alive.current = false; };
    void refresh();
    return () => { alive.current = false; };
  }, [refresh, enabled]);
  useVisiblePoll(() => refresh(), interval, { enabled });
  const ensure = useCallback(async () => {
    if (!project) return state;
    try {
      const s = await commanderApi.managerEnsure(project);
      setState(s); setError("");
      void refresh();
      return s;
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      console.error("[commander] manager_ensure failed", text);
      setError(`Couldn't set up the manager: ${text}`);
      throw e;
    }
  }, [project, state, refresh]);
  return { state, proposals, todos, activity, activityError, exists: !project || state !== null, error, loaded, refresh, ensure };
}
