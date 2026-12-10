import { useEffect, useState } from "react";
import type { HandoffSummary } from "@freddai/shared/agent/types";
import { handoffAge, handoffHost, handoffTitle, type HandoffOutcome } from "./handoff";
import './HandoffCard.css';

/** Shown at the top of a thread while an agent waits for the user to clear a CAPTCHA, 2FA prompt or login wall. */
export function HandoffCard({ handoff, resolving, resolved, error, disabled, onResolve, onOpenPage, now: fixedNow }: {
  handoff: HandoffSummary;
  resolving?: boolean;
  /** Set once the host accepted the resolution and the snapshot still lists the handoff. */
  resolved?: HandoffOutcome | null;
  error?: string;
  /** Offline or otherwise unable to reach the host. */
  disabled?: boolean;
  onResolve: (outcome: HandoffOutcome, note?: string) => void | Promise<void>;
  /** Opens the page (embedded browser on desktop, system browser on mobile). Rejections are shown. */
  onOpenPage?: (url: string) => void | Promise<void>;
  now?: number;
}) {
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => { if (fixedNow !== undefined) return; const t = setInterval(() => setTick(Date.now()), 30_000); return () => clearInterval(t); }, [fixedNow]);
  const [cancelling, setCancelling] = useState(false);
  const [note, setNote] = useState("");
  const [openError, setOpenError] = useState("");
  const locked = !!resolving || !!disabled || !!resolved;
  const host = handoffHost(handoff.url);
  const open = async () => {
    if (!handoff.url || !onOpenPage) return;
    setOpenError("");
    try { await onOpenPage(handoff.url); } catch (e) { setOpenError(e instanceof Error ? e.message : String(e)); }
  };
  return <section className="handoff-card" role="region" aria-label="Agent needs you" data-reason={handoff.reason} data-testid="handoff-card">
    <header><strong>{handoffTitle(handoff.reason)}</strong><span className="handoff-age">{handoffAge(handoff.created_at, fixedNow ?? tick)}</span></header>
    {handoff.note && <p className="handoff-note">{handoff.note}</p>}
    {handoff.url && <p className="handoff-url" title={handoff.url}>{host}</p>}
    {resolved ? <p role="status" className="handoff-status">{resolved === "done" ? "Agent is re-checking the page…" : "Cancelled. Telling the agent…"}</p> : <>
      {cancelling && <label className="handoff-note-field">Reason for cancelling (optional)
        <input type="text" value={note} maxLength={500} disabled={locked} onChange={e => setNote(e.target.value)} placeholder="e.g. I'll do this later" />
      </label>}
      <div className="handoff-actions">
        {handoff.url && onOpenPage && <button type="button" disabled={!!disabled} onClick={() => void open()}>Open page</button>}
        <button type="button" className="handoff-primary" disabled={locked} onClick={() => void onResolve("done")}>I've done it</button>
        {cancelling
          ? <button type="button" disabled={locked} onClick={() => void onResolve("cancelled", note)}>Confirm cancel</button>
          : <button type="button" disabled={locked} onClick={() => setCancelling(true)}>Cancel</button>}
      </div>
    </>}
    {(error || openError) && <p role="alert" className="handoff-error">{error || openError}</p>}
  </section>;
}

/** Compact list-row indicator for a thread with a waiting handoff. */
export function HandoffChip() {
  return <span className="handoff-chip" role="img" aria-label="Waiting for you in the browser" title="Freddai is waiting for you to finish something in the browser">Needs you</span>;
}
