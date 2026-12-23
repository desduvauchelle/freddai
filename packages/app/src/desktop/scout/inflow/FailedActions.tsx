import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import type { ScoutState } from "../types";
import type { ProposalsController } from "../proposals/useProposals";
import type { ProposalView } from "../proposals/proposals-model";
import { approveWithoutProposal, classifyProposal, failureReason, retryNeedsCurrentSteps, sharedReason, type ApproveRunApi } from "./approve-item";
import "./inflow.css";

export interface FailedActionsProps {
  state: ScoutState;
  controller?: ProposalsController;
  /** The host's run API: lets a retry of a proposal whose bucket changed run the bucket's current steps (see `retryNeedsCurrentSteps`). */
  runApi?: ApproveRunApi;
  /** True when the item already has a row in the list below (its row has its own Retry); those are not repeated here. */
  isListed(itemId: string): boolean;
}

/** The latest failed/partial proposal of every item + bucket that no newer proposal replaced (newest first). */
export function failedActions(controller: Pick<ProposalsController, "history" | "byItem">): ProposalView[] {
  const latest = new Map<string, ProposalView>();
  for (const p of controller.history) {
    const k = `${p.item_id}|${p.bucket_id}`;
    const cur = latest.get(k);
    if (!cur || p.created_at > cur.created_at) latest.set(k, p);
  }
  return [...latest.values()]
    .filter(p => (p.state === "failed" || p.state === "partial") && controller.byItem(p.item_id, p.bucket_id)?.id === p.id)
    .sort((a, b) => b.created_at - a.created_at);
}

type Result = { kind: "ok" | "running" | "failed"; text: string };
/** `useProposals.approve` words a repeated approve this way when the host answered with the stored failure (nothing was retried). */
const NOT_RETRIED_RE = /^Not retried/i;

/**
 * "Failed actions (N)": bucket actions that failed or only partly ran for emails that have no row in the list (for example the email was already archived by an earlier step).
 * Each has Retry (the same approve path as a row: the host re-runs only the steps that did not succeed); "Retry all (N)" when there are several.
 */
export function FailedActions({ state, controller: pc, runApi, isListed }: FailedActionsProps) {
  const [results, setResults] = useState<Record<string, Result>>({});
  /** Lines retried from this box stay for a few seconds with their outcome ("Retried: done"); everything else is derived from the current proposal state on every render. */
  const [kept, setKept] = useState<Record<string, ProposalView>>({});
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => { const t = timers.current; return () => { t.forEach(clearTimeout); t.clear(); }; }, []);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ text: string; error: boolean } | undefined>();
  if (!pc || pc.sample) return null;
  // The rule: every latest failed/partial proposal whose email is not visible as a row under the current filters. Header, lines and "Retry all" all use this one list.
  const rows = failedActions(pc).filter(p => !isListed(p.item_id));
  const gone = Object.values(kept).filter(p => !rows.some(r => r.id === p.id));
  if (rows.length === 0 && gone.length === 0) return null;
  const retryable = rows.filter(p => results[p.id]?.kind !== "running");
  const titleOf = (p: ProposalView) => state.items.items.find(i => i.id === p.item_id)?.title ?? p.evidence.find(e => /subject/i.test(e.source))?.text ?? p.item_id;
  const bucketOf = (p: ProposalView) => state.buckets.buckets.find(b => b.id === p.bucket_id)?.name ?? "Deleted bucket";
  const keep = (p: ProposalView) => {
    setKept(k => ({ ...k, [p.id]: p }));
    const t = setTimeout(() => { timers.current.delete(t); setKept(k => { const n = { ...k }; delete n[p.id]; return n; }); setResults(m => { const n = { ...m }; delete n[p.id]; return n; }); }, 5000);
    timers.current.add(t);
  };
  const one = async (p: ProposalView): Promise<Result> => {
    const bucket = state.buckets.buckets.find(b => b.id === p.bucket_id);
    const item = state.items.items.find(i => i.id === p.item_id);
    if (bucket && item && await retryNeedsCurrentSteps(runApi, p.bucket_id, p)) {
      // The bucket changed since this was proposed: run its current steps on the email (a fresh proposal), never the old plan.
      const a = await approveWithoutProposal({ api: runApi, bucket, item, sample: state.sample });
      void pc.reload();
      const r: Result = a.ok ? (a.running ? { kind: "running", text: `Running: ${a.running.skill}\u2026` } : { kind: "ok", text: "Retried: done" }) : { kind: "failed", text: a.error };
      setResults(m => ({ ...m, [p.id]: r }));
      if (r.kind !== "failed") keep(p);
      return r;
    }
    const ok = await pc.approve(p.id);
    const res = pc.result(p.id);
    let r: Result;
    if (!ok) r = { kind: "failed", text: res?.error ?? "Could not retry." };
    else {
      const o = res?.proposal ? classifyProposal(res.proposal) : ({ kind: "done" } as const);
      r = o.kind === "failed" ? { kind: "failed", text: o.error } : o.kind === "running" ? { kind: "running", text: `Running: ${o.skill}\u2026` } : { kind: "ok", text: o.kind === "waiting_read" ? "Retried: waiting until read" : "Retried: done" };
    }
    setResults(m => ({ ...m, [p.id]: r }));
    if (r.kind !== "failed") keep(p);
    return r;
  };
  const retryAll = async () => {
    const todo = retryable;
    setBusy(true); setBanner(undefined);
    const stillFailing: { title: string; reason: string }[] = [], notRetried: { title: string; reason: string }[] = [];
    let n = 0, running = 0;
    try {
      for (const p of todo) {
        // One item that throws must never stop the others: it counts as still failing, with the error text.
        let r: Result;
        try { r = await one(p); }
        catch (e) { const text = e instanceof Error ? e.message : String(e); console.error("scout.retry_all_item_threw", { proposalId: p.id, error: text }); r = { kind: "failed", text }; setResults(m => ({ ...m, [p.id]: r })); }
        if (r.kind === "ok") n += 1;
        else if (r.kind === "running") running += 1;
        else if (NOT_RETRIED_RE.test(r.text)) notRetried.push({ title: titleOf(p), reason: r.text });
        else stillFailing.push({ title: titleOf(p), reason: r.text });
      }
    } finally {
      // The list is refreshed from the host once, so the panel shows host truth (a retry that filed a fresh proposal, or a failure the controller did not see).
      try { await pc.reload(); } catch (e) { console.error("scout.retry_all_reload_failed", { error: e instanceof Error ? e.message : String(e) }); }
      setBusy(false);
    }
    const why = sharedReason(stillFailing.map(f => f.reason));
    const bits = [
      `Retried ${n} of ${todo.length}`,
      ...(running ? [`${running} still running`] : []),
      ...(stillFailing.length ? [`${stillFailing.length} still failing: ${stillFailing.map(f => f.title).join(", ")}${why ? `. Reason: ${why}` : " (see the rows)"}`] : []),
      ...(notRetried.length ? [`${notRetried.length} not retried, the host returned the earlier result: ${notRetried.map(f => f.title).join(", ")}`] : []),
    ];
    setBanner({ text: bits.join(", "), error: stillFailing.length + notRetried.length > 0 });
  };
  const line = (p: ProposalView, canRetry: boolean) => {
    const r = results[p.id];
    const text = r?.text ?? failureReason(p);
    return (
      <li key={p.id} data-testid={`failed-action-${p.id}`}>
        <strong>{bucketOf(p)}</strong>: {titleOf(p)}
        {r?.kind === "ok" || r?.kind === "running" ? <> · <span role="status">{r.text}</span></> : <> · <span role="alert">{text}</span></>}
        {canRetry && r?.kind !== "running" && <> <Button size="sm" variant="outline" disabled={busy || pc.card(p.id).busy} aria-label={`Retry ${titleOf(p)}`} onClick={() => void one(p)}>Retry</Button></>}
      </li>
    );
  };
  return (
    <section className="ifs-fail" aria-label="Failed actions" data-testid="failed-actions">
      <TriangleAlert size={16} aria-hidden />
      <div className="ifs-fail-body">
        <strong>{rows.length > 0 ? `Failed actions (${rows.length})` : "Retry finished"}</strong>
        <ul className="ifs-fail-list">
          {rows.map(p => line(p, true))}
          {gone.map(p => line(p, false))}
        </ul>
        {banner && <div role={banner.error ? "alert" : "status"} data-testid="failed-actions-banner">{banner.text}</div>}
      </div>
      {retryable.length > 1 && <Button size="sm" variant="outline" disabled={busy} onClick={() => void retryAll()}>Retry all ({retryable.length})</Button>}
    </section>
  );
}
