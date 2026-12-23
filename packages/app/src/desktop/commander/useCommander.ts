import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { fetchTimed } from "../../diagnostics/nav-timing";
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
  /** Loud: the last refresh failure, or "" when healthy. Last-known data stays in place while it is set. */
  error: string; loaded: boolean; refresh: () => Promise<void>;
  /** Creates the manager if needed (idempotent) and refreshes. Rejects loudly; a no-op returning the state for the commander scope. */
  ensure: () => Promise<CommanderState | null>;
};

type Snap = { state: CommanderState | null; proposals: Proposal[]; todos: Todo[]; activity: ActivityEntry[]; activityError: string; error: string; loaded: boolean; /** True while state/proposals/todos are the last known ones read from the launch cache, not yet confirmed by the host. */ fromCache?: boolean };
type Demand = { todos: boolean; activity: boolean; interval: number };
type Entry = {
  snap: Snap; listeners: Set<() => void>; demands: Set<Demand>;
  busy: boolean; again: boolean; inflight: Promise<void>; timer: ReturnType<typeof setTimeout> | undefined; generation: number;
};

const EMPTY: Snap = { state: null, proposals: [], todos: [], activity: [], activityError: "", error: "", loaded: false };
const COMMANDER_KEY = "";
const entries = new Map<string, Entry>();
let generation = 0;

const keyOf = (project: string | undefined) => project ?? COMMANDER_KEY;
function entryFor(key: string): Entry {
  let e = entries.get(key);
  if (!e) { e = { snap: EMPTY, listeners: new Set(), demands: new Set(), busy: false, again: false, inflight: Promise.resolve(), timer: undefined, generation }; entries.set(key, e); }
  return e;
}
/** Deep equality over plain JSON data (primitives, arrays, plain objects). */
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !sameData((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  return true;
}
function patch(key: string, entry: Entry, change: Partial<Snap>) {
  if (entries.get(key) !== entry) return; // the store was reset while a request was in flight
  // Polls deliver freshly-deserialised but usually deep-equal data: keep the existing references and stay silent when nothing really changed.
  const next: Snap = { ...entry.snap };
  let changed = false;
  for (const k of Object.keys(change) as (keyof Snap)[]) {
    const v = change[k];
    if (!(k in entry.snap) && v === undefined) continue;
    if (sameData(entry.snap[k], v)) continue;
    (next as Record<string, unknown>)[k] = v; changed = true;
  }
  if (!changed) return;
  entry.snap = next;
  for (const l of [...entry.listeners]) l();
  for (const l of [...storeListeners]) l();
}
const storeListeners = new Set<() => void>();
/** Told after every change to any scope's data (the launch cache persists host-delivered state from here). */
export function subscribeCommanderStore(listener: () => void): () => void { storeListeners.add(listener); return () => { storeListeners.delete(listener); }; }
export type CommanderSeed = { state: CommanderState; proposals: Proposal[]; todos: Todo[] };
/** Last-known data of a scope for persistence (null when the scope has no entry). `fromCache` is true until the host confirmed it. */
export function readCommanderStore(project: string | undefined): { state: CommanderState | null; proposals: Proposal[]; todos: Todo[]; fromCache: boolean; error: string; loaded: boolean } | null {
  const snap = entries.get(keyOf(project))?.snap;
  return snap ? { state: snap.state, proposals: snap.proposals, todos: snap.todos, fromCache: snap.fromCache === true, error: snap.error, loaded: snap.loaded } : null;
}
/** Shows cached data until the first host answer. Refused (false) when the scope already holds host data. A later successful refresh replaces it wholesale. */
export function seedCommanderStore(project: string | undefined, seed: CommanderSeed): boolean {
  const key = keyOf(project), entry = entryFor(key);
  if (entry.snap.loaded || entry.snap.state || entry.snap.fromCache === false) return false;
  patch(key, entry, { state: seed.state, proposals: seed.proposals, todos: seed.todos, fromCache: true });
  return true;
}
const wants = (entry: Entry) => ({ todos: [...entry.demands].some(d => d.todos), activity: [...entry.demands].some(d => d.activity) });
const pollEvery = (entry: Entry) => Math.min(POLL_MS * 100, ...[...entry.demands].map(d => d.interval));

async function refreshOnce(key: string, entry: Entry) {
  const project = key === COMMANDER_KEY ? undefined : key;
  const { todos: wantTodos, activity: wantActivity } = wants(entry);
  try {
    const [s, p, t] = await Promise.all([
      fetchTimed("commander.state", { project: project ?? null }, () => commanderApi.state(project)),
      fetchTimed("commander.proposals", { project: project ?? null }, () => commanderApi.proposals(project), r => ({ count: r?.length ?? 0 })),
      wantTodos ? fetchTimed("commander.todos", { project: project ?? null }, () => commanderApi.todos(project), r => ({ count: r?.length ?? 0 })) : Promise.resolve(null),
    ]);
    patch(key, entry, { state: s ?? null, proposals: p ?? [], ...(t ? { todos: t } : {}), error: "", fromCache: false });
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    console.error("[commander] refresh failed", text);
    patch(key, entry, { error: text }); // last-known state, proposals and todos stay visible
  }
  if (wantActivity) {
    try {
      const rows = await commanderApi.activity({ project, limit: ACTIVITY_LIMIT });
      patch(key, entry, { activity: rows ?? [], activityError: "" });
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      console.error("[commander] activity refresh failed", text);
      patch(key, entry, { activityError: text });
    }
  }
}
/** One refresh at a time per scope. A request made while one is in flight reruns once (`rerun`) or just joins it. */
function refreshScope(key: string, rerun = true): Promise<void> {
  const entry = entryFor(key);
  if (entry.busy) { if (rerun) entry.again = true; return entry.inflight; }
  entry.busy = true;
  entry.inflight = (async () => {
    do { entry.again = false; await refreshOnce(key, entry); } while (entry.again && entries.get(key) === entry);
    entry.busy = false;
    patch(key, entry, { loaded: true });
  })();
  return entry.inflight;
}

// One poller per scope while at least one subscriber is mounted: a non-overlapping timeout chain that pauses while the window is hidden.
function schedule(key: string, entry: Entry) {
  clearTimeout(entry.timer); entry.timer = undefined;
  if (!entry.demands.size || entries.get(key) !== entry || (typeof document !== "undefined" && document.hidden)) return;
  entry.timer = setTimeout(async () => {
    entry.timer = undefined;
    if (entries.get(key) !== entry || !entry.demands.size || (typeof document !== "undefined" && document.hidden)) return;
    try { await refreshScope(key); } catch { /* refreshOnce reports its own failures */ }
    schedule(key, entry);
  }, pollEvery(entry));
}
function resume() {
  for (const [key, entry] of entries) {
    if (!entry.demands.size) continue;
    if (typeof document !== "undefined" && document.hidden) { clearTimeout(entry.timer); entry.timer = undefined; continue; }
    void refreshScope(key).finally(() => schedule(key, entry));
  }
}
let listening = false;
function ensureListeners() {
  if (listening || typeof document === "undefined") return;
  listening = true;
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("focus", resume);
}
function register(key: string, demand: Demand): () => void {
  const entry = entryFor(key);
  const hadCoverage = wants(entry);
  ensureListeners();
  const first = entry.demands.size === 0;
  entry.demands.add(demand);
  // Mount refresh: join a request already in flight, rerun only when this subscriber needs data that request skipped.
  void refreshScope(key, (demand.todos && !hadCoverage.todos) || (demand.activity && !hadCoverage.activity));
  if (first || entry.timer === undefined) schedule(key, entry);
  return () => {
    entry.demands.delete(demand);
    if (!entry.demands.size) { clearTimeout(entry.timer); entry.timer = undefined; }
  };
}

/** Test and sign-out hook: forget every scope's data and stop all pollers. Mounted hooks re-register on their next render. */
export function resetCommanderStore(): void {
  generation += 1;
  const old = [...entries.values()];
  entries.clear();
  for (const e of old) { clearTimeout(e.timer); e.timer = undefined; e.demands.clear(); }
  for (const e of old) for (const l of [...e.listeners]) l();
}
/** Test hook: how many scopes are currently being polled. */
export function activeCommanderPollers(): number { return [...entries.values()].filter(e => e.demands.size > 0).length; }

/**
 * Shared Master Chief / manager data. State, proposals and to-dos live in a module-level store keyed by scope, so every hook
 * instance for the same scope reads the same last-known data on mount and ONE poller (every 3s) serves them all while any is mounted.
 * A manager that does not exist yet is not an error: `state` is null and `exists` is false.
 * Failures set `error` (never swallowed), keep the last-known content, and clear on the next success.
 */
export function useCommander({ scope = COMMANDER_SCOPE, todos: wantTodos = true, activity: wantActivity = false, interval = POLL_MS, enabled = true }:
  { scope?: ChiefScope; todos?: boolean; /** Poll the activity log (set while the Activity tab is visible). */ activity?: boolean; interval?: number; enabled?: boolean } = {}): CommanderData {
  const project = scopeProjectId(scope), key = keyOf(project);
  const subscribe = useCallback((listener: () => void) => {
    const entry = entryFor(key);
    entry.listeners.add(listener);
    return () => { entry.listeners.delete(listener); };
  }, [key, generation]); // eslint-disable-line react-hooks/exhaustive-deps
  const snap = useSyncExternalStore(subscribe, () => entries.get(key)?.snap ?? EMPTY, () => EMPTY);
  useEffect(() => {
    if (!enabled) return;
    return register(key, { todos: wantTodos, activity: wantActivity, interval });
  }, [key, enabled, wantTodos, wantActivity, interval, generation]); // eslint-disable-line react-hooks/exhaustive-deps
  const refresh = useCallback(() => refreshScope(key), [key]);
  const stateRef = useRef(snap.state);
  stateRef.current = snap.state;
  const ensure = useCallback(async () => {
    if (!project) return stateRef.current;
    try {
      const s = await commanderApi.managerEnsure(project);
      const entry = entryFor(key);
      patch(key, entry, { state: s, error: "" });
      void refreshScope(key);
      return s;
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      console.error("[commander] manager_ensure failed", text);
      patch(key, entryFor(key), { error: `Couldn't set up the manager: ${text}` });
      throw e;
    }
  }, [project, key]);
  return { state: snap.state, proposals: snap.proposals, todos: snap.todos, activity: snap.activity, activityError: snap.activityError, exists: !project || snap.state !== null, error: snap.error, loaded: snap.loaded, refresh, ensure };
}
