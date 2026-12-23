import { useCallback, useEffect, useRef, useState } from "react";
import { scoutAutoApi, type MutedSender, type ScoutAutoApi } from "../auto-api";
import type { ProposalView } from "../proposals/proposals-model";
import { unsubscribeKindText, unsubscribeNote } from "../rules/run-log-model";
import "./inflow.css";

export type MutedApi = Pick<ScoutAutoApi, "mutedSenders" | "unmuteSender"> & Partial<Pick<ScoutAutoApi, "isAvailable">>;

/** Today's executed proposals that still have an unsubscribe waiting for an automatic retry (one per item and bucket, latest proposal only). */
export function retriesScheduled(proposals: readonly ProposalView[], start: number): number {
  const latest = new Map<string, ProposalView>();
  for (const p of proposals) { const k = `${p.item_id}|${p.bucket_id}`; const c = latest.get(k); if (!c || p.created_at > c.created_at) latest.set(k, p); }
  let n = 0;
  for (const p of latest.values()) if (p.state === "executed" && (p.decided_at ?? p.created_at) >= start && p.results.some(r => unsubscribeNote(r) && (r.evidence?.unsubscribe as { outcome?: string } | undefined)?.outcome === "retry_scheduled")) n += 1;
  return n;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** "3 senders could not be unsubscribed, their mail is now archived automatically" and/or "1 unsubscribe will be retried automatically". */
export function unsubscribeStatusText(muted: number, retries: number): string {
  const parts: string[] = [];
  if (muted > 0) parts.push(`${plural(muted, "sender", "senders")} could not be unsubscribed, their mail is now archived automatically`);
  if (retries > 0) parts.push(`${plural(retries, "unsubscribe", "unsubscribes")} will be retried automatically`);
  return parts.join(" · ");
}

/** One quiet line under the failure banner; click to list the senders with a "Stop auto-archiving" button each. Renders nothing when there is nothing to say. */
export function UnsubscribeStatus({ api = scoutAutoApi, retries, sample }: { api?: MutedApi; retries: number; sample?: boolean }) {
  const [muted, setMuted] = useState<MutedSender[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const warned = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    if (sample || (api.isAvailable && !api.isAvailable())) return;
    try { const list = await api.mutedSenders(); if (alive.current) setMuted(Array.isArray(list) ? list : []); }
    catch (e) {
      // A host that does not know the method yet must not break the screen: said once, treated as empty.
      if (!warned.current) { warned.current = true; console.error("scout.muted_senders_unavailable", { error: e instanceof Error ? e.message : String(e) }); }
      if (alive.current) setMuted([]);
    }
  }, [api, sample]);
  useEffect(() => { void load(); }, [load]);
  if (muted.length === 0 && retries === 0) return null;
  const stop = async (m: MutedSender) => {
    const key = `${m.sender}|${m.account}|${m.bucket_id}`;
    setBusy(key); setError(undefined);
    try { await api.unmuteSender({ sender: m.sender, account: m.account, bucket_id: m.bucket_id }); await load(); }
    catch (e) { const message = e instanceof Error ? e.message : String(e); console.error("scout.unmute_sender_failed", { sender: m.sender, bucketId: m.bucket_id, error: message }); if (alive.current) setError(`Could not stop auto-archiving ${m.sender}: ${message}`); }
    finally { if (alive.current) setBusy(undefined); }
  };
  return (
    <div className="ifs-note" data-testid="unsubscribe-status">
      {muted.length > 0
        ? <button type="button" className="ifs-note-toggle" aria-expanded={open} onClick={() => setOpen(o => !o)}>{unsubscribeStatusText(muted.length, retries)}</button>
        : <span>{unsubscribeStatusText(0, retries)}</span>}
      {open && muted.length > 0 && (
        <ul className="ifs-note-list" aria-label="Senders archived automatically">
          {muted.map(m => {
            const key = `${m.sender}|${m.account}|${m.bucket_id}`;
            return (
              <li key={key} title={m.reason || undefined}>
                <strong>{m.sender}</strong>
                <span>{unsubscribeKindText(m.kind)}</span>
                <button type="button" className="ifs-note-act" disabled={busy === key} aria-label={`Stop auto-archiving ${m.sender}`} onClick={() => void stop(m)}>Stop auto-archiving</button>
              </li>
            );
          })}
        </ul>
      )}
      {error && <div role="alert">{error}</div>}
    </div>
  );
}
