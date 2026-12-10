import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActivityEntry, NoteSummary, Proposal, Todo } from '../../desktop/commander/api';
import { COMMANDER_SCOPE, scopeProjectId, type ChiefScope } from '../../desktop/commander/scope';
import { tracePoll } from '../js-trace';
import type { CommanderClient, CompanionClient, CompanionCommanderState } from '../companion';

export const COMMANDER_POLL_MS = 5000;
export const ACTIVITY_LIMIT = 200;
export type CommanderData = {
  state: CompanionCommanderState | null; proposals: Proposal[]; todos: Todo[]; notes: NoteSummary[];
  /** The action log, newest first. Only fetched while `options.activity` is on. */
  activity: ActivityEntry[]; activityError: string;
  /** Master Chief always exists once the Mac answers; a manager exists only after `ensure()` (or the agent) created it. */
  exists: boolean;
  /** True after the first answer from the Mac for this scope, so "not started" is never shown while still loading. */
  loaded: boolean;
  /** Loud: set whenever a Mac call failed, cleared by the next success. */
  error: string; loading: boolean; refresh: () => Promise<void>;
  /** Creates the manager when missing (idempotent) and refreshes. Rejects with the Mac's message. */
  ensure: () => Promise<CompanionCommanderState>;
};
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** A commander client whose every call addresses one project's manager (the project id is the MANAGED project's). Without a project it is the Master Chief client untouched. */
export function bindCommander(commander: CommanderClient, project?: string): CommanderClient {
  if (!project) return commander;
  return {
    ...commander,
    state: (() => commander.state(project)) as CommanderClient['state'],
    activity: input => commander.activity ? commander.activity({ ...input, project }) : Promise.reject(new Error('Your Mac does not support the manager activity log (update Freddai on your Mac).')),
    proposals: () => commander.proposals(project),
    respond: input => commander.respond({ ...input, project }),
    todos: () => commander.todos(project),
    saveTodo: todo => commander.saveTodo(todo, project),
    notes: () => commander.notes(project),
    readNote: name => commander.readNote(name, project),
    writeNote: (name, body) => commander.writeNote(name, body, project),
    deleteNote: name => commander.deleteNote(name, project),
  };
}

/** Polls Master Chief (or one project's manager) from the paired Mac through `client.commander`. Errors are surfaced, never swallowed. */
export function useCommanderData(client: CompanionClient | undefined, enabled: boolean, options: { lists?: boolean; intervalMs?: number; scope?: ChiefScope; activity?: boolean } = {}): CommanderData {
  const { lists = false, intervalMs = COMMANDER_POLL_MS, scope = COMMANDER_SCOPE, activity: wantActivity = false } = options;
  const projectId = scopeProjectId(scope);
  const [state, setState] = useState<CompanionCommanderState | null>(null);
  const [proposals, setProposals] = useState<Proposal[]>([]), [todos, setTodos] = useState<Todo[]>([]), [notes, setNotes] = useState<NoteSummary[]>([]);
  const [activity, setActivity] = useState<ActivityEntry[]>([]), [activityError, setActivityError] = useState('');
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [loaded, setLoaded] = useState(false);
  const alive = useRef(true);
  const raw = client?.commander;
  const commander = useMemo(() => raw && bindCommander(raw, projectId), [raw, projectId]);
  // A different chief must never show the previous one's data.
  useEffect(() => { setState(null); setProposals([]); setTodos([]); setNotes([]); setActivity([]); setActivityError(''); setError(''); setLoaded(false); }, [projectId]);
  const refresh = useCallback(async () => {
    if (!commander) return;
    try {
      const [s, p, t, n] = await Promise.all([commander.state(), commander.proposals(), lists ? commander.todos() : Promise.resolve(null), lists ? commander.notes() : Promise.resolve(null)]);
      if (!alive.current) return;
      setState(s); setProposals(p); if (t) setTodos(t); if (n) setNotes(n); setError(''); setLoaded(true);
    } catch (e) {
      console.error('[commander] refresh failed', { scope: projectId ?? 'commander' }, e);
      if (alive.current) setError(message(e));
    } finally { if (alive.current) setLoading(false); }
    if (!wantActivity) return;
    try {
      const entries = await (commander.activity ? commander.activity({ limit: ACTIVITY_LIMIT }) : Promise.reject(new Error('Your Mac does not support the activity log (update Freddai on your Mac).')));
      if (alive.current) { setActivity(entries); setActivityError(''); }
    } catch (e) {
      console.error('[commander] activity refresh failed', { scope: projectId ?? 'commander' }, e);
      if (alive.current) setActivityError(message(e));
    }
  }, [commander, lists, wantActivity, projectId]);
  const ensure = useCallback(async () => {
    if (!projectId || !raw?.ensureManager) throw new Error(raw ? 'Your Mac does not support project managers (update Freddai on your Mac).' : 'Your Mac is not connected.');
    const created = await raw.ensureManager(projectId);
    if (alive.current) { setState(created); setLoaded(true); setError(''); }
    void refresh();
    return created;
  }, [raw, projectId, refresh]);
  useEffect(() => {
    alive.current = true;
    if (!enabled || !commander) return () => { alive.current = false; };
    setLoading(true); void refresh();
    const pollName = `commander:${projectId ?? 'chief'}`;
    tracePoll(pollName, true);
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh(); }, intervalMs);
    return () => { tracePoll(pollName, false, 'cleanup'); alive.current = false; clearInterval(timer); };
  }, [enabled, commander, refresh, intervalMs]);
  return { state, proposals, todos, notes, activity, activityError, exists: state !== null, loaded, error, loading, refresh, ensure };
}
