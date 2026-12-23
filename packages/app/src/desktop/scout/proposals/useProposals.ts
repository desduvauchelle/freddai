import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScoutAutoApi, UndoResult } from "../auto-api";
import type { Decision } from "../types";
import { HostRetryCancelled, useReloadOnResume, withHostRetry } from "../host-retry";
import { classifyProposal } from "../inflow/approve-item";
import { waitingForRead } from "../rules/run-log-model";
import { errorText, isStaleError, isTerminal, RAN_STATES, snoozeUntil, type ProposalView } from "./proposals-model";

export type ProposalsApi = Pick<ScoutAutoApi, "isAvailable" | "proposals" | "respond" | "issueAction" | "runStatus"> & Partial<Pick<ScoutAutoApi, "undo">>;

export interface CardState { busy: boolean; error?: string; stale: boolean; polling: boolean; note?: string }
export interface BatchState { total: number; done: number; running: boolean; error?: string; failedId?: string }

export interface UseProposalsOptions {
  api: ProposalsApi;
  /** Show `fixture` instead of calling the host; Approve is a no-op with a toast. */
  sample?: boolean;
  fixture?: ProposalView[];
  now?: () => number;
  pollMs?: number;
  /** 2 s x 30 = 60 s. */
  maxPolls?: number;
  /** Called once a decision has really taken effect on the host (approve: when the run ran). */
  onResolved?: (itemId: string, action: Decision) => void;
}

export interface ProposalsController {
  sample: boolean;
  available: boolean;
  loading: boolean;
  loadError?: string;
  /** The host is briefly unavailable and the proposals read is being retried; `loadError` stays empty meanwhile. */
  retrying: boolean;
  /** True once the pending/stale/running proposals were read successfully at least once. False means "unknown", not "none". */
  loaded: boolean;
  /** Pending, stale, running and touched proposals, newest first. */
  proposals: ProposalView[];
  /** Executed and failed proposals the host holds (any age); the Inflow header filters them to today. Empty for sample data. */
  history: ProposalView[];
  /** Set when executed/failed proposals could not be loaded, so the header can say its numbers are incomplete. */
  historyError?: string;
  pendingCount: number;
  /**
   * The proposal that decides what the row shows: a live one (pending, stale, running, or touched this session), else the item's LATEST finished
   * proposal when it is failed or partial (so Retry survives an app restart). With `bucketId`, only that bucket's finished proposals count.
   * A newer executed proposal hides an older failed one; a live proposal always wins.
   */
  byItem(itemId: string, bucketId?: string): ProposalView | undefined;
  card(id: string): CardState;
  batch(bucketId: string): BatchState | undefined;
  notice?: string;
  reload(): Promise<void>;
  /** Approves a pending proposal, or explicitly retries a failed/partial one (the host then re-runs only the steps that did not succeed). False when the host refused or answered with an unchanged failed/partial result. */
  approve(id: string): Promise<boolean>;
  /** What the last `approve(id)` got back: the host's proposal (its state may be failed/partial/executing even when approve resolved true), or the error. */
  result(id: string): { proposal?: ProposalView; error?: string } | undefined;
  /** `quiet`: reject on the host without reporting a decision (the item is being moved to another bucket, not ignored). */
  ignore(id: string, opts?: { quiet?: boolean }): Promise<boolean>;
  notNow(id: string): Promise<boolean>;
  approveAll(bucketId: string, ids: string[]): Promise<void>;
  /** `scout_auto_undo`. Rejects with the host's message; the caller toasts it. Sample data rejects too (nothing ran). */
  undo(proposalId: string): Promise<UndoResult>;
}

const classifyReason = (p: ProposalView): string => { const o = classifyProposal(p); return o.kind === "failed" ? o.error : "unknown"; };
const IDLE: CardState = { busy: false, stale: false, polling: false };
const ACTIVE = new Set(["pending", "stale", "approved", "executing"]);

export function useProposals(opts: UseProposalsOptions): ProposalsController {
  const { api, sample = false, pollMs = 2000, maxPolls = 30 } = opts;
  const [list, setList] = useState<ProposalView[]>(() => (sample ? opts.fixture ?? [] : []));
  const [cards, setCards] = useState<Record<string, CardState>>({});
  const [batches, setBatches] = useState<Record<string, BatchState>>({});
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [retrying, setRetrying] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const loadRun = useRef<AbortController | undefined>(undefined);
  const [history, setHistory] = useState<ProposalView[]>([]);
  const [historyError, setHistoryError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const listRef = useRef(list);
  listRef.current = list;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const sampleRef = useRef(sample);
  sampleRef.current = sample;
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const alive = useRef(true);
  const polling = useRef(new Set<string>());
  const lastError = useRef<string | undefined>(undefined);
  const lastResult = useRef(new Map<string, { proposal?: ProposalView; error?: string }>());
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const available = sample || api.isAvailable();

  useEffect(() => { alive.current = true; const t = timers.current; return () => { alive.current = false; loadRun.current?.abort(); t.forEach(clearTimeout); t.clear(); if (noticeTimer.current) clearTimeout(noticeTimer.current); }; }, []);

  const patchCard = useCallback((id: string, patch: Partial<CardState>) => setCards(c => ({ ...c, [id]: { ...(c[id] ?? IDLE), ...patch } })), []);
  const merge = useCallback((p: ProposalView) => setList(l => (l.some(x => x.id === p.id) ? l.map(x => (x.id === p.id ? { ...x, ...p } : x)) : [p, ...l])), []);
  const touch = useCallback((id: string) => setTouched(t => new Set(t).add(id)), []);
  const say = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => alive.current && setNotice(undefined), 4000);
  }, []);

  const resolved = useCallback((p: ProposalView) => {
    if (RAN_STATES.includes(p.state)) optsRef.current.onResolved?.(p.item_id, "approve");
  }, []);

  const poll = useCallback((id: string) => {
    if (polling.current.has(id)) return;
    polling.current.add(id);
    patchCard(id, { polling: true, note: undefined });
    let n = 0;
    const finish = (patch: Partial<CardState>) => { polling.current.delete(id); if (alive.current) patchCard(id, { polling: false, ...patch }); };
    const tick = () => {
      const handle = setTimeout(async () => {
        timers.current.delete(handle);
        if (!alive.current) return;
        n += 1;
        try {
          const { proposal } = await api.runStatus(id);
          if (!alive.current) return;
          merge(proposal);
          if (isTerminal(proposal.state)) { finish({}); resolved(proposal); return; }
          if (waitingForRead(proposal)) { finish({}); return; } // parked until the mail is read: not running, the host retries at its next check
        } catch (e) { finish({ error: `Could not read the run status: ${errorText(e)}` }); return; }
        if (n >= maxPolls) { finish({ note: "Still running after 60 seconds. Reopen this card later to check." }); return; }
        tick();
      }, pollMs);
      timers.current.add(handle);
    };
    tick();
  }, [api, maxPolls, merge, patchCard, pollMs, resolved]);

  const reload = useCallback(async () => {
    if (sample || !api.isAvailable()) return;
    loadRun.current?.abort();
    const ctl = new AbortController();
    loadRun.current = ctl;
    setLoading(true);
    try {
      const [pending, stale, running] = await withHostRetry("scout_auto_proposals", () => Promise.all([api.proposals({ state: "pending" }), api.proposals({ state: "stale" }), api.proposals({ state: "executing" })]), { signal: ctl.signal, onRetrying: () => { if (alive.current) setRetrying(true); } });
      if (!alive.current || sampleRef.current || ctl.signal.aborted) return;
      const next = [...pending.proposals, ...stale.proposals, ...running.proposals];
      setList(prev => { const ids = new Set(next.map(p => p.id)); return [...next, ...prev.filter(p => !ids.has(p.id) && touchedRef.current.has(p.id))]; });
      setLoadError(undefined); setRetrying(false); setLoaded(true);
      running.proposals.forEach(p => poll(p.id));
      try {
        const [executed, failed, partial] = await Promise.all([api.proposals({ state: "executed" }), api.proposals({ state: "failed" }), api.proposals({ state: "partial" })]);
        if (!alive.current || sampleRef.current) return;
        setHistory([...executed.proposals, ...failed.proposals, ...partial.proposals]);
        setHistoryError(undefined);
      } catch (e) {
        console.error("scout-proposals.history_load_failed", { message: errorText(e) });
        if (alive.current) setHistoryError(`Could not load executed, failed and partial proposals: ${errorText(e)}`);
      }
    } catch (e) {
      if (e instanceof HostRetryCancelled) return;
      console.error("scout-proposals.load_failed", { message: errorText(e) });
      if (alive.current && !ctl.signal.aborted) { setLoadError(`Could not load proposals: ${errorText(e)}`); setRetrying(false); }
    } finally { if (alive.current && loadRun.current === ctl) setLoading(false); }
  }, [api, poll, sample]);
  const touchedRef = useRef(touched);
  touchedRef.current = touched;
  useEffect(() => { void reload(); }, [reload]);
  useReloadOnResume(!!loadError, () => { void reload(); });
  useEffect(() => { if (sample) setList(optsRef.current.fixture ?? []); }, [sample, opts.fixture]);

  const approve = useCallback(async (id: string): Promise<boolean> => {
    if (sample) { say("Sample data: nothing was approved or sent."); return false; }
    patchCard(id, { busy: true, error: undefined, note: undefined });
    try {
      const r = await api.respond(id, "approve");
      if (!alive.current) return true;
      touch(id);
      merge(r.proposal);
      lastResult.current.set(id, { proposal: r.proposal });
      // A repeated approve answers with the stored result. When that is a failure, nothing was retried: say so with the stored step error, never success.
      if (r.unchanged && (r.proposal.state === "failed" || r.proposal.state === "partial")) {
        const message = `Not retried, the host returned the earlier result: ${classifyReason(r.proposal)}`;
        lastError.current = message;
        lastResult.current.set(id, { proposal: r.proposal, error: message });
        patchCard(id, { busy: false, error: message });
        return false;
      }
      patchCard(id, { busy: false });
      if (isTerminal(r.proposal.state)) resolved(r.proposal); else poll(id);
      return true;
    } catch (e) {
      const message = errorText(e);
      lastError.current = message;
      lastResult.current.set(id, { error: message });
      if (!alive.current) return false;
      // A failed/partial proposal stays failed/partial when the retry is refused ("Bucket changed since this was proposed..."): the host's text shows on the row as-is.
      const prior = listRef.current.find(x => x.id === id)?.state;
      if (isStaleError(message) && prior !== "failed" && prior !== "partial") { setList(l => l.map(x => (x.id === id ? { ...x, state: "stale" } : x))); patchCard(id, { busy: false, stale: true, error: message }); }
      else patchCard(id, { busy: false, error: message });
      return false;
    }
  }, [api, merge, patchCard, poll, resolved, sample, say, touch]);

  const decideOut = useCallback(async (id: string, run: () => Promise<unknown>, action: Decision, sampleMsg: string, quiet = false): Promise<boolean> => {
    if (sample) { say(sampleMsg); return false; }
    patchCard(id, { busy: true, error: undefined });
    try {
      await run();
      if (!alive.current) return true;
      const p = listRef.current.find(x => x.id === id);
      setHidden(h => new Set(h).add(id));
      patchCard(id, { busy: false });
      if (p && !quiet) optsRef.current.onResolved?.(p.item_id, action);
      return true;
    } catch (e) {
      const message = errorText(e);
      if (alive.current) patchCard(id, { busy: false, error: message, ...(isStaleError(message) ? { stale: true } : {}) });
      return false;
    }
  }, [patchCard, sample, say]);

  const ignore = useCallback((id: string, o?: { quiet?: boolean }) => decideOut(id, () => api.respond(id, "reject"), "ignore", "Sample data: nothing was ignored.", !!o?.quiet), [api, decideOut]);
  const notNow = useCallback((id: string) => {
    const p = listRef.current.find(x => x.id === id);
    return decideOut(id, () => api.issueAction(p?.issue_id ?? "", "snooze", { until: snoozeUntil((optsRef.current.now ?? Date.now)()) }), "not_now", "Sample data: nothing was snoozed.");
  }, [api, decideOut]);

  const approveAll = useCallback(async (bucketId: string, ids: string[]) => {
    if (sample) { say("Sample data: nothing was approved or sent."); return; }
    const todo = ids.filter(id => { const st = listRef.current.find(p => p.id === id)?.state; return st === "pending" || st === "failed" || st === "partial"; });
    setBatches(b => ({ ...b, [bucketId]: { total: todo.length, done: 0, running: true } }));
    let done = 0;
    for (const id of todo) {
      const ok = await approve(id);
      if (!alive.current) return;
      if (!ok) { setBatches(b => ({ ...b, [bucketId]: { total: todo.length, done, running: false, failedId: id, error: `Stopped after ${done} of ${todo.length}. ${lastError.current ?? "The next one failed."}` } })); return; }
      done += 1;
      setBatches(b => ({ ...b, [bucketId]: { total: todo.length, done, running: done < todo.length } }));
    }
  }, [approve, sample, say]);

  const undo = useCallback(async (id: string): Promise<UndoResult> => {
    if (sample) throw new Error("Sample data: nothing ran, so there is nothing to undo.");
    if (!api.undo) throw new Error("This Scout client cannot undo (scout_auto_undo is missing).");
    patchCard(id, { busy: true, error: undefined });
    try {
      const r = await api.undo(id);
      if (alive.current) { touch(id); merge(r.proposal); patchCard(id, { busy: false }); }
      return r;
    } catch (e) {
      if (alive.current) patchCard(id, { busy: false, error: `Could not undo: ${errorText(e)}` });
      throw e;
    }
  }, [api, merge, patchCard, sample, touch]);

  const proposals = useMemo(() => list
    .filter(p => !hidden.has(p.id) && p.state !== "rejected" && (ACTIVE.has(p.state) || touched.has(p.id)))
    .sort((a, b) => b.created_at - a.created_at), [list, hidden, touched]);
  // Proposals finished in this session (merged from approve / run-status) join the loaded history, newest data winning.
  const historyAll = useMemo(() => {
    const live = list.filter(p => p.state === "executed" || p.state === "failed" || p.state === "partial");
    const ids = new Set(live.map(p => p.id));
    return [...live, ...history.filter(p => !ids.has(p.id))];
  }, [list, history]);
  const pendingCount = proposals.filter(p => p.state === "pending").length;
  const rank = (s: string) => (s === "pending" ? 0 : s === "stale" ? 2 : 1);
  return useMemo(() => ({
    sample, available, loading, loadError, retrying, loaded, proposals, history: historyAll, historyError, pendingCount, notice, reload, approve, result: (id: string) => lastResult.current.get(id), ignore, notNow, approveAll, undo,
    byItem: (itemId: string, bucketId?: string) => {
      // With a known owning bucket, a live proposal from any other bucket is stale for this row: never its chain, count or Retry.
      const owned = (p: ProposalView) => !bucketId || p.bucket_id === bucketId;
      const live = proposals.filter(p => p.item_id === itemId && owned(p)).sort((a, b) => rank(a.state) - rank(b.state))[0];
      if (live) return live;
      const latest = historyAll.filter(p => p.item_id === itemId && (bucketId === undefined || p.bucket_id === bucketId)).sort((a, b) => b.created_at - a.created_at)[0];
      return latest && (latest.state === "failed" || latest.state === "partial") ? latest : undefined;
    },
    card: (id: string) => cards[id] ?? IDLE,
    batch: (bucketId: string) => batches[bucketId],
  }), [sample, available, loading, loadError, retrying, loaded, proposals, historyAll, historyError, pendingCount, notice, reload, approve, ignore, notNow, approveAll, undo, cards, batches]);
}
