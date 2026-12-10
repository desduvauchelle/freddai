import { useEffect } from "react";
import { Check, CircleAlert, Loader2, Circle, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { isAuthError } from "../reconnect";
import { ReconnectButton } from "../ReconnectButton";
import { checkAccountAuth, useAccountAuth } from "../accountAuth";
import { agentDisplayName } from "../types";
import { ThreadCard } from "../../conversation/ThreadCard";
import { PHASE_LABELS, PIPELINE_PHASES, showAndTell, type ShowAndTell, type ShowAndTellStore } from "./showAndTell";
import "./show-and-tell.css";

export const DONE_DISMISS_MS = 10_000;
const MAX_THREAD_CARDS = 3;

/** Progress for a sent walk: transcribing → analyzing → grabbing frames → starting thread, then a live card for each started thread (opened through ThreadLinksContext), or a loud error with a fallback. */
export function ProgressCard({ walk, store = showAndTell, dismissAfterMs = DONE_DISMISS_MS, accounts = [] }: { accounts?: { id: string; name: string; provider: string }[]; walk: ShowAndTell; store?: ShowAndTellStore; dismissAfterMs?: number }) {
  const done = walk.phase === "done";
  useEffect(() => {
    if (!done) return;
    const id = walk.id;
    const t = setTimeout(() => store.dismiss(id), dismissAfterMs);
    return () => clearTimeout(t);
  }, [done, store, dismissAfterMs, walk.id]);
  const usedId = walk.sendOpts?.account ?? "";
  const authFailure = walk.phase === "error" && isAuthError(walk.error) && accounts.some(a => a.id === usedId);
  const auth = useAccountAuth(usedId);
  useEffect(() => { if (authFailure) void checkAccountAuth(usedId); }, [authFailure, usedId]);
  if (walk.phase === "error") {
    const used = walk.sendOpts && accounts.find(a => a.id === walk.sendOpts!.account);
    // The shared auth state wins over the old error text: once the account validates, no Reconnect is offered.
    const expired = isAuthError(walk.error) && auth.status !== "valid";
    return <section className="show-and-tell-card" data-state="error" role="alert" aria-label="Show and tell failed">
      <header><CircleAlert size={15} aria-hidden="true" /><strong>Show and tell failed</strong></header>
      {expired && used && <p className="show-and-tell-error" role="status">{agentDisplayName(used)} sign-in expired.</p>}
      <p className="show-and-tell-error">{walk.error}</p>
      {walk.transcript && <details className="show-and-tell-transcript"><summary>Raw transcript</summary><pre>{walk.transcript}</pre></details>}
      <div className="show-and-tell-actions">
        <Button type="button" variant="ghost" size="sm" onClick={() => void store.cancel(walk.id)}>Discard</Button>
        {!walk.sendOpts && <Button type="button" size="sm" onClick={() => store.dismiss(walk.id)}>Recover saved recording</Button>}
        {expired && used && <ReconnectButton account={used.id} provider={used.provider} />}
        {walk.sendOpts && <Button type="button" size="sm" onClick={() => void store.sendTranscript(walk.id)}>Send transcript as is</Button>}
      </div>
    </section>;
  }
  if (done) {
    const ids = walk.sessionIds ?? (walk.sessionId ? [walk.sessionId] : []);
    const shown = ids.slice(0, MAX_THREAD_CARDS);
    return <section className="show-and-tell-card" data-state="done" role="status" aria-label="Show and tell processed">
      <header><Check size={15} aria-hidden="true" /><strong>Show and tell processed</strong>
        <button type="button" className="show-and-tell-close" aria-label="Dismiss" onClick={() => store.dismiss(walk.id)}><X size={13} aria-hidden="true" /></button></header>
      {shown.map(id => <ThreadCard key={id} threadId={id} />)}
      {ids.length > shown.length && <span className="show-and-tell-count">+{ids.length - shown.length} more {ids.length - shown.length === 1 ? "thread" : "threads"} started</span>}
    </section>;
  }
  const active = PIPELINE_PHASES.indexOf(walk.phase);
  return <section className="show-and-tell-card" data-state="working" role="status" aria-label="Show and tell progress">
    <header><Loader2 size={15} className="show-and-tell-spin" aria-hidden="true" /><strong>Processing show and tell</strong></header>
    <ol className="show-and-tell-steps">
      {PIPELINE_PHASES.map((phase, i) => <li key={phase} data-step={i < active ? "done" : i === active ? "active" : "todo"} aria-current={i === active ? "step" : undefined}>
        {i < active ? <Check size={12} aria-hidden="true" /> : i === active ? <Loader2 size={12} className="show-and-tell-spin" aria-hidden="true" /> : <Circle size={12} aria-hidden="true" />}
        {phase === "launching" && i === active && (walk.total ?? 0) > 1 ? `Starting thread ${Math.min((walk.launched ?? 0) + 1, walk.total!)}/${walk.total}` : PHASE_LABELS[phase]}
      </li>)}
    </ol>
  </section>;
}
