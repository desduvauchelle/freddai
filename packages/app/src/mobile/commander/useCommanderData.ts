import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActivityEntry, NoteSummary, Proposal, Todo } from '../../desktop/commander/api';
import { COMMANDER_SCOPE, scopeProjectId, type ChiefScope } from '../../desktop/commander/scope';
import { tracePoll } from '../js-trace';
import type { CommanderClient, CompanionClient, CompanionCommanderState } from '../companion';

export const COMMANDER_POLL_MS = 5000;
export const ACTIVITY_LIMIT = 200;
/** Last-known Master Chief data from the disk cache: shown until the Mac answers (`loaded` stays false), never in place of an answer. */
export type CommanderSeed = { state: CompanionCommanderState | null; proposals: Proposal[]; todos: Todo[]; notes: NoteSummary[] };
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
/** Keeps the held object when a poll returns the same data, so consumers do not re-render every tick for nothing. */
const sameValue = <T,>(old: T, next: T): T => old === next || JSON.stringify(old) === JSON.stringify(next) ? old : next;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Poll back-off while the Mac does not answer: the base interval doubles per consecutive failure after the first, up to this cap. Reset by a success, the `online` event or a foreground. */
export const COMMANDER_BACKOFF_MAX_MS = 60_000;
export const commanderBackoffMs = (baseMs: number, failures: number): number => Math.min(COMMANDER_BACKOFF_MAX_MS, baseMs * 2 ** Math.min(Math.max(failures - 1, 0), 10));
/** A `state` answer this young is reused by the next caller (openCommander followed by the hook's mount round asked twice before). */
export const COMMANDER_STATE_REUSE_MS = 2000;
/** A hook that mounts again (the chief returning from under a thread sheet) serves its held copy when it is younger than this, and the polling it restarts keeps it current. */
export const COMMANDER_REMOUNT_FRESH_MS = 30_000;
/** A fetch that has been in flight this long is not joined by a new poll/foreground round (it may be dead after a suspend). */
const JOIN_INFLIGHT_MS = 8000;

type CommanderSnap = { state: CompanionCommanderState | null; proposals: Proposal[]; todos: Todo[] | null; notes: NoteSummary[] | null };
type StoreEntry = {
  snap: CommanderSnap | null; at: number; failures: number; seq: number; committed: number;
  inflight: { promise: Promise<CommanderSnap>; lists: boolean; startedAt: number } | null;
  stateCall: { promise: Promise<CompanionCommanderState | null>; startedAt: number } | null; stateValue: { value: CompanionCommanderState | null; at: number } | null;
};
/** Last-known Master Chief data per Mac client and scope. It lives outside any component, so a hook that unmounts (the thread sheet opens over the chief) and mounts again finds it and refetches only when stale. */
const stores = new WeakMap<object, Map<string, StoreEntry>>();
function entryFor(raw: object, projectId: string | undefined): StoreEntry {
  let byScope = stores.get(raw);
  if (!byScope) { byScope = new Map(); stores.set(raw, byScope); }
  let e = byScope.get(projectId ?? '');
  if (!e) { e = { snap: null, at: 0, failures: 0, seq: 0, committed: 0, inflight: null, stateCall: null, stateValue: null }; byScope.set(projectId ?? '', e); }
  return e;
}
/** One `state` call at a time per scope, and a fresh answer is reused: callers that ask within a moment of each other share a single host call. `fresh` always asks the Mac. */
function sharedState(e: StoreEntry, call: () => Promise<CompanionCommanderState | null>, fresh: boolean): Promise<CompanionCommanderState | null> {
  const now = Date.now();
  if (!fresh) {
    if (e.stateCall) return e.stateCall.promise;
    if (e.stateValue && now - e.stateValue.at < COMMANDER_STATE_REUSE_MS) return Promise.resolve(e.stateValue.value);
  }
  const promise = call().then(value => { e.stateValue = { value, at: Date.now() }; return value; }).finally(() => { if (e.stateCall?.promise === promise) e.stateCall = null; });
  e.stateCall = { promise, startedAt: now };
  return promise;
}
/** The Master Chief `state` through the shared store (what the hook's own round uses), so `openCommander` and the hook's mount do not each call the Mac. */
export function commanderStateShared(commander: CommanderClient | undefined): Promise<CompanionCommanderState | null> {
  if (!commander) return Promise.resolve(null);
  return sharedState(entryFor(commander, undefined), () => commander.state(), false);
}
type FetchOptions = { /** Serve the held snapshot when it is younger than this. */ maxAgeMs: number; /** Join a round already in flight instead of starting another. A refresh after a write must not (that answer predates the write). */ join: boolean };
/** One round of the 4 commander calls, shared: a caller that arrives while one is in flight (and may join) gets that round's answer. Older answers never overwrite newer ones. */
function fetchSnapshot(raw: object, commander: CommanderClient, projectId: string | undefined, lists: boolean, opts: FetchOptions): Promise<CommanderSnap> {
  const e = entryFor(raw, projectId);
  const now = Date.now();
  if (e.snap && now - e.at < opts.maxAgeMs && (!lists || (e.snap.todos && e.snap.notes))) return Promise.resolve(e.snap);
  if (opts.join && e.inflight && (e.inflight.lists || !lists) && now - e.inflight.startedAt < JOIN_INFLIGHT_MS) return e.inflight.promise;
  const seq = ++e.seq;
  const promise = (async (): Promise<CommanderSnap> => {
    try {
      const [state, proposals, todos, notes] = await Promise.all([sharedState(e, () => commander.state(), !opts.join), commander.proposals(), lists ? commander.todos() : Promise.resolve(null), lists ? commander.notes() : Promise.resolve(null)]);
      if (seq < e.committed) return e.snap!;
      const prev = e.snap;
      e.snap = { state, proposals, todos: todos ?? prev?.todos ?? null, notes: notes ?? prev?.notes ?? null };
      e.committed = seq; e.at = Date.now(); e.failures = 0;
      return e.snap;
    } catch (err) {
      if (seq >= e.committed) e.failures++;
      throw err;
    }
  })();
  e.inflight = { promise, lists, startedAt: now };
  const clear = () => { if (e.inflight?.promise === promise) e.inflight = null; };
  promise.then(clear, clear);
  return promise;
}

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
export function useCommanderData(client: CompanionClient | undefined, enabled: boolean, options: { lists?: boolean; intervalMs?: number; scope?: ChiefScope; activity?: boolean; seed?: CommanderSeed | null } = {}): CommanderData {
  const { lists = false, intervalMs = COMMANDER_POLL_MS, scope = COMMANDER_SCOPE, activity: wantActivity = false } = options;
  const projectId = scopeProjectId(scope);
  const rawClient = client?.commander;
  // What this scope already got from the Mac in this session (a hook that unmounted while a thread sheet covered the chief): shown at once, refetched only when stale.
  const held = useRef<CommanderSnap | null>(null);
  if (held.current === null && rawClient) held.current = entryFor(rawClient, projectId).snap;
  const [state, setState] = useState<CompanionCommanderState | null>(held.current?.state ?? null);
  const [proposals, setProposals] = useState<Proposal[]>(held.current?.proposals ?? []), [todos, setTodos] = useState<Todo[]>(held.current?.todos ?? []), [notes, setNotes] = useState<NoteSummary[]>(held.current?.notes ?? []);
  const [activity, setActivity] = useState<ActivityEntry[]>([]), [activityError, setActivityError] = useState('');
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [loaded, setLoaded] = useState(() => held.current !== null);
  const alive = useRef(true);
  const seed = options.seed;
  const loadedRef = useRef(held.current !== null);
  loadedRef.current = loaded;
  // One effect owns both the scope reset and the disk seed, in that order: a separate reset effect declared after the seed one used to run in the same commit and wipe the seed (content appeared, then vanished until the first poll).
  const scopeRef = useRef(projectId);
  useEffect(() => {
    if (scopeRef.current !== projectId) {
      // A different chief must never show the previous one's data (only on a real change, never on mount).
      scopeRef.current = projectId; loadedRef.current = false;
      setState(null); setProposals([]); setTodos([]); setNotes([]); setActivity([]); setActivityError(''); setError(''); setLoaded(false);
    }
    // The disk copy fills in only while nothing from the Mac has arrived for this scope.
    if (!seed || loadedRef.current || projectId) return;
    setState(old => old ?? seed.state); setProposals(old => old.length ? old : seed.proposals); setTodos(old => old.length ? old : seed.todos); setNotes(old => old.length ? old : seed.notes);
  }, [seed, projectId]);
  const raw = client?.commander;
  const commander = useMemo(() => raw && bindCommander(raw, projectId), [raw, projectId]);
  const apply = useCallback((snap: CommanderSnap) => {
    setState(old => sameValue(old, snap.state)); setProposals(old => sameValue(old, snap.proposals)); if (snap.todos) setTodos(old => sameValue(old, snap.todos!)); if (snap.notes) setNotes(old => sameValue(old, snap.notes!)); setError(''); setLoaded(true);
  }, []);
  /** One round through the shared store. `opts` defaults to a forced, non-joining round (what a caller that just wrote something needs). */
  const load = useCallback(async (opts: FetchOptions = { maxAgeMs: 0, join: false }) => {
    if (!commander || !raw) return;
    try {
      const snap = await fetchSnapshot(raw, commander, projectId, lists, opts);
      if (!alive.current) return;
      apply(snap);
    } catch (e) {
      console.error('[commander] refresh failed', { scope: projectId ?? 'commander' }, e);
      if (alive.current) setError(message(e));
    } finally { if (alive.current) setLoading(false); }
  }, [commander, raw, lists, projectId, apply]);
  const refresh = useCallback(async () => {
    if (!commander) return;
    await load();
    if (!wantActivity) return;
    try {
      const entries = await (commander.activity ? commander.activity({ limit: ACTIVITY_LIMIT }) : Promise.reject(new Error('Your Mac does not support the activity log (update Freddai on your Mac).')));
      if (alive.current) { setActivity(entries); setActivityError(''); }
    } catch (e) {
      console.error('[commander] activity refresh failed', { scope: projectId ?? 'commander' }, e);
      if (alive.current) setActivityError(message(e));
    }
  }, [commander, load, wantActivity, projectId]);
  const ensure = useCallback(async () => {
    if (!projectId || !raw?.ensureManager) throw new Error(raw ? 'Your Mac does not support project managers (update Freddai on your Mac).' : 'Your Mac is not connected.');
    const created = await raw.ensureManager(projectId);
    if (alive.current) { setState(created); setLoaded(true); setError(''); }
    void refresh();
    return created;
  }, [raw, projectId, refresh]);
  useEffect(() => {
    alive.current = true;
    if (!enabled || !commander || !raw) return () => { alive.current = false; };
    let cancelled = false;
    const entry = entryFor(raw, projectId);
    const pollName = `commander:${projectId ?? 'chief'}`;
    tracePoll(pollName, true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** The next round, `intervalMs` after the last one, backing off (capped) while the Mac keeps failing. Every round restarts it, so a foreground round is not followed by a stale tick. */
    const schedule = () => { clearTimeout(timer); if (!cancelled) timer = setTimeout(tick, commanderBackoffMs(intervalMs, entry.failures)); };
    const round = async (opts: FetchOptions) => {
      clearTimeout(timer);
      if (wantActivity) { await refresh(); } else await load(opts);
      schedule();
    };
    const tick = () => { if (document.visibilityState === 'visible') void round({ maxAgeMs: 0, join: true }); else schedule(); };
    // Mount: a copy younger than `remountFreshMs` is served as is (the chief just came back from under a thread sheet); anything older is fetched now.
    const remountFreshMs = Math.max(intervalMs, COMMANDER_REMOUNT_FRESH_MS);
    const fresh = !!entry.snap && Date.now() - entry.at < remountFreshMs && (!lists || !!(entry.snap.todos && entry.snap.notes));
    if (fresh) { apply(entry.snap!); setLoading(false); if (wantActivity) void refresh(); schedule(); }
    else { setLoading(true); void round({ maxAgeMs: remountFreshMs, join: true }); }
    // Reopening the app: answer now instead of waiting for the next tick (a held approval must show at once). The round restarts the interval.
    const onVisible = () => { if (document.visibilityState === 'visible') void round({ maxAgeMs: 0, join: true }); };
    // The network is back: forget the back-off and ask now.
    const onOnline = () => { entry.failures = 0; void round({ maxAgeMs: 0, join: true }); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => { tracePoll(pollName, false, 'cleanup'); cancelled = true; alive.current = false; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('online', onOnline); };
  }, [enabled, commander, raw, refresh, load, apply, intervalMs, projectId, lists, wantActivity]);
  return { state, proposals, todos, notes, activity, activityError, exists: state !== null, loaded, error, loading, refresh, ensure };
}
