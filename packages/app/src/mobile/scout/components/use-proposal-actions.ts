import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompanionClient } from '../../companion';
import type { Proposal } from '../../../desktop/scout/auto-api';
import { snoozeUntil } from '../../../desktop/scout/proposals/proposals-model';
import { issueAction, respondProposal, runStatus, undoProposal } from '../scout-client';
import { errorMessage } from '../types';
import { waitingForRead } from '../../../desktop/scout/rules/run-log-model';
import { draftProblem, failureText, isSettled } from './scout-format';

/** Poll delays after an approve that is still running (same ladder as the desktop). Tests shorten it. */
export const scoutTiming = { pollDelays: [2000, 4000, 8000, 15000, 30000] as number[] };

export type Busy = 'approve' | 'ignore' | 'snooze' | 'undo';
export type RowState = { busy?: Busy; error?: string; polling?: boolean; note?: string };
export type BatchState = { running: boolean; message?: string; error?: string };
export type ApproveOutcome = { ok: true } | { ok: false; error: string };

export type ProposalActions = {
  /** The newest proposal this session knows of (an approve, undo or status poll may have changed it). */
  view(p: Proposal): Proposal;
  row(id: string): RowState;
  batch(key: string): BatchState | undefined;
  /** What the last Ignore / Not now did, for a status line. */
  notice: string | undefined;
  /** True once the proposal was ignored or snoozed: it leaves the list. */
  gone(id: string): boolean;
  approve(p: Proposal): Promise<ApproveOutcome>;
  ignore(p: Proposal): Promise<boolean>;
  notNow(p: Proposal): Promise<boolean>;
  undo(p: Pick<Proposal, 'id'>): Promise<boolean>;
  approveAll(key: string, proposals: Proposal[]): Promise<void>;
  /** Forget local overrides: call after fresh data arrives from the Mac. */
  reset(): void;
};

/**
 * Every write a phone can do on a proposal: approve (then follow the run), ignore, not now, undo, approve all.
 * Each call is guarded against double taps, keeps the Mac's own error text on the row, and never reports success it did not get.
 */
export function useProposalActions(client: CompanionClient): ProposalActions {
  const [patches, setPatches] = useState<Record<string, Proposal>>({});
  const [goneIds, setGoneIds] = useState<Record<string, true>>({});
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [batches, setBatches] = useState<Record<string, BatchState>>({});
  const [notice, setNotice] = useState<string | undefined>();
  const alive = useRef(true);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const inflight = useRef(new Set<string>());
  const polling = useRef(new Set<string>());
  const clientRef = useRef(client); clientRef.current = client;
  useEffect(() => { alive.current = true; const t = timers.current; return () => { alive.current = false; t.forEach(clearTimeout); t.clear(); }; }, []);

  const patchRow = useCallback((id: string, patch: Partial<RowState>) => { if (alive.current) setRows(r => ({ ...r, [id]: { ...r[id], ...patch } })); }, []);
  const merge = useCallback((p: Proposal) => { if (alive.current) setPatches(m => ({ ...m, [p.id]: p })); }, []);

  const poll = useCallback((id: string) => {
    if (polling.current.has(id)) return;
    polling.current.add(id);
    patchRow(id, { polling: true, note: undefined });
    const finish = (patch: Partial<RowState>) => { polling.current.delete(id); patchRow(id, { polling: false, ...patch }); };
    const step = (n: number) => {
      if (n >= scoutTiming.pollDelays.length) { finish({ note: 'Still running. Check again in a moment.' }); return; }
      const handle = setTimeout(async () => {
        timers.current.delete(handle);
        if (!alive.current) return;
        try {
          const { proposal } = await runStatus(clientRef.current, id);
          if (!alive.current) return;
          merge(proposal);
          if (isSettled(proposal.state) || waitingForRead(proposal)) { finish({}); return; } // a run parked until the mail is read is not running: stop polling, the Mac retries at its next check
        } catch (e) { finish({ error: `Could not read the run status: ${errorMessage(e)}` }); return; }
        step(n + 1);
      }, scoutTiming.pollDelays[n]);
      timers.current.add(handle);
    };
    step(0);
  }, [merge, patchRow]);

  const guarded = useCallback(async <T,>(id: string, busy: Busy, run: () => Promise<T>, fail: (e: unknown) => T): Promise<T> => {
    if (inflight.current.has(id)) return fail(new Error('Already working on this one.'));
    inflight.current.add(id);
    patchRow(id, { busy, error: undefined, note: undefined });
    try { return await run(); }
    catch (e) { patchRow(id, { error: errorMessage(e) }); return fail(e); }
    finally { inflight.current.delete(id); patchRow(id, { busy: undefined }); }
  }, [patchRow]);

  const approve = useCallback((p: Proposal): Promise<ApproveOutcome> => {
    // Never send blind: a send or forward whose outgoing message cannot be read is not approved from the phone.
    const problem = draftProblem(p);
    if (problem) { patchRow(p.id, { error: problem }); return Promise.resolve({ ok: false, error: problem }); }
    return guarded<ApproveOutcome>(p.id, 'approve', async () => {
      const r = await respondProposal(clientRef.current, p.id, 'approve');
      merge(r.proposal);
      if (r.unchanged && (r.proposal.state === 'failed' || r.proposal.state === 'partial')) {
        const error = `Not retried, the Mac returned the earlier result: ${failureText(r.proposal) ?? r.proposal.state}`;
        patchRow(p.id, { error });
        return { ok: false, error };
      }
      if (!isSettled(r.proposal.state) && !waitingForRead(r.proposal)) poll(p.id);
      return { ok: true };
    }, e => ({ ok: false, error: errorMessage(e) }));
  }, [guarded, merge, patchRow, poll]);

  const hide = useCallback((id: string, text: string) => { if (alive.current) { setGoneIds(g => ({ ...g, [id]: true })); setNotice(text); } }, []);
  const ignore = useCallback((p: Proposal) => guarded(p.id, 'ignore', async () => {
    await respondProposal(clientRef.current, p.id, 'reject');
    hide(p.id, 'Ignored.');
    return true;
  }, () => false), [guarded, hide]);
  const notNow = useCallback((p: Proposal) => guarded(p.id, 'snooze', async () => {
    await issueAction(clientRef.current, p.issue_id, 'snooze', { until: snoozeUntil(Date.now()) });
    hide(p.id, 'Not now: it comes back tomorrow morning.');
    return true;
  }, () => false), [guarded, hide]);
  const undo = useCallback((p: Pick<Proposal, 'id'>) => guarded(p.id, 'undo', async () => {
    const r = await undoProposal(clientRef.current, p.id);
    merge(r.proposal);
    return true;
  }, () => false), [guarded, merge]);

  const approveAll = useCallback(async (key: string, proposals: Proposal[]) => {
    const open = proposals.filter(p => p.state === 'pending');
    const todo = open.filter(p => !draftProblem(p));
    const left = open.length - todo.length;
    const leftText = left ? ` ${left} skipped: their outgoing message could not be read.` : '';
    setBatches(b => ({ ...b, [key]: { running: true } }));
    let done = 0;
    for (const p of todo) {
      const r = await approve(p);
      if (!alive.current) return;
      if (!r.ok) { setBatches(b => ({ ...b, [key]: { running: false, error: `Stopped after ${done} of ${todo.length}: ${r.error}.${leftText}` } })); return; }
      done += 1;
    }
    setBatches(b => ({ ...b, [key]: { running: false, message: `Approved ${done}.${leftText}` } }));
  }, [approve]);

  const reset = useCallback(() => { setPatches({}); setGoneIds({}); setBatches({}); setNotice(undefined); }, []);

  return {
    view: p => (patches[p.id] ? { ...p, ...patches[p.id] } : p),
    row: id => rows[id] ?? {},
    batch: key => batches[key],
    notice, gone: id => !!goneIds[id],
    approve, ignore, notNow, undo, approveAll, reset,
  };
}
