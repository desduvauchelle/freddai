import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Check, Loader2, Maximize2, ShieldCheck, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import type { Pending, Session } from "../types";
import { describeRequest, IconAction } from "../AgentRequest";
import { observeHeightAsCssVar } from "../measuredCssVar";
import { ApprovalContext, approvalThreadContext, CollapsibleCommand } from "../ApprovalContext";
import "./toasts.css";

const MAX_VISIBLE = 3;
const EXIT_MS = 160;

export type ApprovalRequest = { id: string; session: Session; pending: Pending; provider: string };

/** One request per session that is waiting on the user, oldest first. The id is stable for as long as the request is. */
export function approvalRequests(sessions: Session[], providerFor: (session: Session) => string): ApprovalRequest[] {
  return sessions
    .filter(s => s.pending && !s.archived && s.deleted_at == null)
    .map((s, index) => ({ index, request: { id: `${s.id}:${s.pending!.request_id ?? s.pending!.id}`, session: s, pending: s.pending!, provider: providerFor(s) } }))
    .sort((a, b) => (a.request.pending.freddai?.asked_at ?? Infinity) - (b.request.pending.freddai?.asked_at ?? Infinity) || a.index - b.index)
    .map(x => x.request);
}

type Props = {
  requests: ApprovalRequest[];
  /** The Home view lists these threads itself, marked "Waiting for answer". */
  hidden?: boolean;
  /** Session whose details modal is open; its toast is hidden meanwhile. */
  detailsSessionId?: string | null;
  /** Plain allow / decline. Must reject on failure so the toast can show why. */
  onReply: (session: Session, allow: boolean) => Promise<unknown>;
  onDetails: (sessionId: string) => void;
  onOpenThread: (sessionId: string) => void;
  onShowAll: () => void;
  /** Display name of the session's project. */
  projectName?: (session: Session) => string | undefined;
};

function Toast({ request, leaving, projectName, onReply, onDetails, onOpenThread }: { request: ApprovalRequest; leaving: boolean } & Pick<Props, "onReply" | "onDetails" | "onOpenThread" | "projectName">) {
  const { session, pending, provider } = request;
  const info = describeRequest(pending, provider);
  const [sending, setSending] = useState<boolean | null>(null); // allow flag of the in-flight reply
  const [error, setError] = useState("");
  const locked = useRef(false);
  const summary = info.isQuestion ? info.questions[0]?.question || info.reason : info.command; // no generic reason line for other requests: the context rows already carry the why
  const thread = approvalThreadContext(session, info.why);
  const needsForm = info.isQuestion || info.isElicitation;
  async function reply(allow: boolean) {
    if (locked.current) return;
    locked.current = true; setError(""); setSending(allow);
    try { await onReply(session, allow); }
    catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(JSON.stringify({ event: "approval_toast.respond_failed", sessionId: session.id, requestId: pending.request_id ?? pending.id ?? null, error: message }));
      setError(message);
    } finally { locked.current = false; setSending(null); }
  }
  const busy = sending !== null;
  return <div className={`approval-toast${leaving ? " approval-toast-leaving" : ""}`} role="group" aria-label={`${info.heading}: ${session.title}`} aria-hidden={leaving || undefined} data-testid="approval-toast">
    <div className="approval-toast-head">
      <ShieldCheck size={15} aria-hidden="true" className="approval-toast-icon" />
      <strong>{info.heading}</strong>
      {!info.isQuestion && <span className="approval-toast-tool">{info.tool}</span>}
    </div>
    <ApprovalContext title={session.title} projectName={projectName?.(session)} doingNow={thread.doingNow} why={thread.why} onOpenThread={() => onOpenThread(session.id)} />
    {info.command && !info.isQuestion
      ? <CollapsibleCommand text={info.command} className="approval-toast-box approval-toast-command" />
      : summary ? <div className="approval-toast-box"><span className="approval-toast-summary" title={summary}>{summary}</span></div> : null}
    {error && <p role="alert" className="approval-toast-error">{error}</p>}
    <div className="approval-toast-actions">
      {needsForm
        ? <Button size="sm" onClick={() => onDetails(session.id)} disabled={busy}>{info.isQuestion ? "Answer…" : "Review…"}</Button>
        : <>
          {info.carried
            ? <Button size="sm" onClick={() => void reply(true)} disabled={busy}>{sending === true ? "Sending…" : "Allow and resume"}</Button>
            : <IconAction label="Allow once" variant="default" size="icon-sm" icon={sending === true ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Check size={16} aria-hidden="true" />} onClick={() => void reply(true)} disabled={busy} />}
          <IconAction label="Decline" size="icon-sm" icon={sending === false ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <X size={16} aria-hidden="true" />} onClick={() => void reply(false)} disabled={busy} />
        </>}
      <IconAction label="Open thread" variant="ghost" size="icon-sm" icon={<ArrowUpRight size={16} aria-hidden="true" />} onClick={() => onOpenThread(session.id)} />
      {!needsForm && <IconAction label="Details" variant="ghost" size="icon-sm" icon={<Maximize2 size={16} aria-hidden="true" />} onClick={() => onDetails(session.id)} disabled={busy} />}
    </div>
  </div>;
}

export function ApprovalToasts({ requests, hidden, detailsSessionId, onReply, onDetails, onOpenThread, onShowAll, projectName }: Props) {
  const shown = useMemo(() => hidden ? [] : requests.filter(r => r.session.id !== detailsSessionId), [requests, hidden, detailsSessionId]);
  const visible = shown.slice(0, MAX_VISIBLE);
  const more = shown.length - visible.length;
  // Keep a just-resolved toast on screen for the exit animation.
  const [leaving, setLeaving] = useState<{ request: ApprovalRequest; index: number }[]>([]);
  const previous = useRef<ApprovalRequest[]>([]);
  useEffect(() => {
    const prev = previous.current;
    previous.current = visible;
    if (hidden) { setLeaving([]); return; }
    const gone = prev.map((request, index) => ({ request, index })).filter(p => !visible.some(v => v.id === p.request.id));
    setLeaving(current => current.filter(c => !visible.some(v => v.id === c.request.id)));
    if (!gone.length) return;
    setLeaving(current => [...current, ...gone.filter(g => !current.some(c => c.request.id === g.request.id))]);
    // Not cancelled on cleanup: if the list changes again within EXIT_MS the next run only sees its own diff, so a cancelled timer would leave these rows stuck (invisible, but still making the stack scrollable).
    window.setTimeout(() => setLeaving(current => current.filter(c => !gone.some(g => g.request.id === c.request.id))), EXIT_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible.map(v => v.id).join("|"), hidden]);
  const rows = visible.map(request => ({ request, leaving: false }));
  for (const l of [...leaving].sort((a, b) => a.index - b.index)) if (!rows.some(r => r.request.id === l.request.id)) rows.splice(Math.min(l.index, rows.length), 0, { request: l.request, leaving: true });
  const empty = hidden || (!rows.length && !more);
  const section = useRef<HTMLElement | null>(null);
  // Oldest first, so the newest request is last: keep it in view when the stack is taller than the space available.
  useEffect(() => { const el = section.current; if (el) el.scrollTop = el.scrollHeight; }, [rows.length, more]);
  // Publish height + gap so Sonner notices stack above this column.
  useEffect(() => {
    const el = section.current;
    if (empty || !el) return;
    return observeHeightAsCssVar(el, "--approval-stack-height", h => h + 8);
  }, [empty]);
  if (empty) return null;
  return <section ref={section} className="approval-toasts" role="region" aria-label="Requests waiting for an answer">
    <div className="approval-toasts-list" aria-live="assertive" aria-relevant="additions">
      {rows.map(r => <Toast key={r.request.id} request={r.request} leaving={r.leaving} onReply={onReply} onDetails={onDetails} onOpenThread={onOpenThread} projectName={projectName} />)}
      {more > 0 && <button type="button" className="approval-toast-more" onClick={onShowAll}>See all waiting threads</button>}
    </div>
  </section>;
}
