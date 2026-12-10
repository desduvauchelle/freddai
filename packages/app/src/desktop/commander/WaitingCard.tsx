import { MessageInput } from "../../conversation/MessageComposer";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowUp, ArrowUpRight, Check, CircleAlert, CircleHelp, Pencil, Trash2, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { commanderApi, type Proposal } from "./api";
import { msg } from "./CommanderMemory";
import { ApprovalCard } from "./ApprovalCard";
import { ProjectPill } from "../../ProjectPill";
import { ResultMarkdown } from "./ResultMarkdown";
import { describeWaiting, emailSourceLine, relativeAge, threadState, type ThreadState, type WaitingContext, type WaitingItem, type WaitingThread } from "./describeWaiting";
import type { Todo } from "./api";
import { alsoTitles } from "./reviewGroups";

const NO_PROPOSALS: readonly Proposal[] = [];
const NO_TODOS: readonly Todo[] = [];
/** Lookup maps the explanation needs. `allThreads` must be every session, not only the commander's own sub-threads. */
export function useWaitingContext(allThreads: readonly WaitingThread[], projects: readonly { id: string; name: string; color?: string }[], todos: readonly Todo[], commanderName: string, proposals: readonly Proposal[] = NO_PROPOSALS): WaitingContext {
  return useMemo(() => ({
    threadsById: Object.fromEntries(allThreads.map(t => [t.id, t])), projectsById: Object.fromEntries(projects.map(p => [p.id, p])),
    todosById: Object.fromEntries(todos.map(t => [t.id, t])), commanderName,
    proposalsByTodoId: Object.fromEntries(proposals.filter(p => p.status === "pending" && p.todo_id).map(p => [p.todo_id!, p])),
  }), [allThreads, projects, todos, commanderName, proposals]);
}

/** A pending proposal as a WaitingCard, or, once answered, the plain outcome card (result, error, link to the started thread). */
export function ProposalCard({ proposal, decided, ctx, onDecided, onOpenThread, scopeProject }: {
  proposal: Proposal; decided?: Proposal; ctx: WaitingContext; onDecided: (p: Proposal) => void; onOpenThread?: (id: string) => void;
  /** The manager whose store holds this proposal; omit for Master Chief. */ scopeProject?: string;
}) {
  const shown = decided ?? proposal;
  if (shown.status !== "pending") {
    const proj = shown.project ? ctx.projectsById[shown.project] : undefined;
    return <ApprovalCard proposal={shown} projectName={proj?.name} projectColor={proj?.color} onOpenThread={onOpenThread} />;
  }
  return <WaitingCard item={{ type: "proposal", proposal }} ctx={ctx} onDecided={onDecided} onOpenThread={onOpenThread} scopeProject={scopeProject} />;
}

/** The linked thread as a clickable single-line title, with the relative time right-aligned on the same row. */
function ThreadLine({ state, id, onOpenThread, age }: { state: ThreadState; id: string | null; onOpenThread?: (id: string) => void; age: string }) {
  return <div className="commander-wthread">
    {id && state.live !== "missing"
      ? <button type="button" className="commander-wthread-title" disabled={!onOpenThread} title={state.title} onClick={() => onOpenThread?.(id)}>{state.title || "Untitled thread"}</button>
      : <span className="commander-wthread-title commander-muted">{id ? "Thread no longer available" : "No linked thread"}</span>}
    {age && <span className="commander-muted commander-wage">{age}</span>}
  </div>;
}

/** Compact thread status for a thread that is not finished (running, waiting, failed, stopped); nothing for a finished one. */
function LiveChip({ state }: { state: ThreadState }) {
  if (state.quiet || state.live === "missing") return null;
  return <span className="commander-wstate"><i className="commander-wdot" data-live={state.live} aria-hidden="true" />{state.label}</span>;
}

/** "You asked": only the ask's first plain-text line; the whole ask is in the tooltip. */
function AskRow({ ask }: { ask: { short: string; full: string } }) {
  if (!ask.short) return null;
  return <div className="commander-wrow commander-wask" title={ask.full}><span className="commander-wlabel">You asked</span><p className="commander-wask-text">{ask.short}</p></div>;
}

function ResultRow({ result }: { result: { label: string; markdown: string } | null | undefined }) {
  if (!result) return null;
  return <div className="commander-wrow"><span className="commander-wlabel">{result.label}</span><ResultMarkdown markdown={result.markdown} /></div>;
}

/** One icon-only action with a tooltip; `label` is also the accessible name. */
function IconAction({ label, tip, variant, Icon, onClick, disabled, extra }: { label: string; tip: string; variant: "yes" | "no" | "ghost"; Icon: typeof Check; onClick: () => void; disabled?: boolean; extra?: string }) {
  return <Tooltip>
    <TooltipTrigger asChild><button type="button" className={`commander-btn commander-wicon${extra ? ` ${extra}` : ""}`} data-variant={variant} aria-label={label} disabled={disabled} onClick={onClick}><Icon size={15} aria-hidden="true" /></button></TooltipTrigger>
    <TooltipContent>{tip}</TooltipContent>
  </Tooltip>;
}

/** Text clamped to `lines` lines; the Show more toggle appears only when the text really overflows them. */
function Clamped({ text, strong = false, pre = false, lines = 2 }: { text: string; strong?: boolean; pre?: boolean; lines?: number }) {
  const [open, setOpen] = useState(false), [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    void document.fonts?.ready.then(measure);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure); ro.observe(el);
    return () => ro.disconnect();
  }, [text, open, lines]);
  const toggle = overflows || open;
  return <div className="commander-wrow-text" data-strong={strong || undefined} data-pre={pre || undefined}>
    <p ref={ref} data-clamped={!open ? "" : undefined} style={{ "--wlines": lines } as CSSProperties}>{text}</p>
    {toggle && <button type="button" className="commander-link commander-more" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? "Show less" : "Show more"}</button>}
  </div>;
}

function Row({ label, text, strong, pre, lines }: { label: string; text: string; strong?: boolean; pre?: boolean; lines?: number }) {
  return <div className="commander-wrow"><span className="commander-wlabel">{label}</span><Clamped text={text} strong={strong} pre={pre} lines={lines} /></div>;
}

/**
 * One consistent "waiting on you" card for pending proposals and to-dos needing review:
 * what was asked, what was done, the actual question, and what each answer does.
 */
export function WaitingCard({ item, merged = NO_TODOS, ctx, onDecided, onChanged, onOpenThread, onReplyToThread, now, scopeProject }: {
  item: WaitingItem; ctx: WaitingContext;
  /** Other to-dos for the same thread that this to-do card also stands for: shown as "Also:", and every answer is applied to them too. */
  merged?: readonly Todo[];
  /** Proposal answered (approved, declined or failed): the parent keeps showing the outcome. */
  onDecided?: (p: Proposal) => void;
  /** To-do updated. */
  onChanged?: () => void;
  onOpenThread?: (id: string) => void;
  /** Sends text into a thread (running: queued; idle: starts a new turn). Without it a to-do card has no answer controls. */
  onReplyToThread?: (threadId: string, text: string) => Promise<void>; now?: number;
  /** The manager whose store holds this item. Answers must be sent to that store; omit for Master Chief. */ scopeProject?: string;
}) {
  const d = describeWaiting(item, ctx, now);
  const v = d.todo;
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const original = d.details.prompt ?? "";
  const [editing, setEditing] = useState(false), [prompt, setPrompt] = useState(original);
  const age = v?.age ?? relativeAge(d.at, now);
  const [reply, setReply] = useState("");
  const replyRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { const el = replyRef.current; if (el) { el.style.height = "auto"; el.style.height = `${Math.min(el.scrollHeight, 120)}px`; } }, [reply]);
  const title = item.type === "proposal" ? item.proposal.summary : item.todo.title;
  const also = item.type === "todo" ? alsoTitles(item.todo.title, merged) : [];

  async function answerProposal(approve: boolean) {
    if (item.type !== "proposal") return;
    setBusy(true); setError("");
    try {
      const edited = approve && editing && prompt !== original ? prompt : undefined;
      const result = await (scopeProject ? commanderApi.proposalRespond(item.proposal.id, approve, edited, scopeProject) : commanderApi.proposalRespond(item.proposal.id, approve, edited));
      setEditing(false); onDecided?.(result);
    } catch (e) { setError(`Couldn't send your answer: ${msg(e)}`); } finally { setBusy(false); }
  }
  /** Applies one change to the shown to-do and every merged one, so none is left waiting. Throws the first failure after trying all. */
  async function saveAll(patchFor: (id: string) => Parameters<typeof commanderApi.todoSave>[0]) {
    if (item.type !== "todo") return;
    const results = await Promise.allSettled([item.todo, ...merged].map(t => { const patch = patchFor(t.id); return scopeProject ? commanderApi.todoSave(patch, scopeProject) : commanderApi.todoSave(patch); }));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  async function answerTodo(status: "done" | "open" | "dropped") {
    if (item.type !== "todo") return;
    setBusy(true); setError("");
    try {
      await saveAll(id => status === "done" ? { id, status, completion_basis: "user_confirmed" as const } : { id, status });
      onChanged?.();
    } catch (e) {
      console.error("[commander] to-do answer failed", { id: item.todo.id, status, scopeProject, error: msg(e) });
      setError(`Couldn't update "${title}": ${msg(e)}`);
      // A to-do the host cannot find is gone or lives elsewhere; reload so the card is not a permanent dead end. The error stays visible.
      if (/not found/i.test(msg(e))) onChanged?.();
    } finally { setBusy(false); }
  }

  /** Sends the answer into the linked thread; only then moves the to-do on. Both failures stay on the card. */
  async function sendAnswer(answer: string) {
    const text = answer.trim();
    if (item.type !== "todo" || !v || !d.threadId || !onReplyToThread || !text) return;
    setBusy(true); setError("");
    try { await onReplyToThread(d.threadId, `Decision on “${v.headline}”: ${text}`); }
    catch (e) {
      console.error("[commander] reply to thread failed", { todo: item.todo.id, thread: d.threadId, error: msg(e) });
      setError(`Couldn't send your answer to the thread: ${msg(e)}`); setBusy(false); return;
    }
    try {
      await saveAll(id => ({ id, status: "in_progress" as const }));
      setReply(""); onChanged?.();
    } catch (e) {
      console.error("[commander] to-do update after reply failed", { todo: item.todo.id, thread: d.threadId, error: msg(e) });
      setError(`Your answer was sent to the thread, but updating the to-do failed: ${msg(e)}`);
    } finally { setBusy(false); }
  }

  const canEdit = item.type === "proposal" && item.proposal.tool === "freddai_start_task" && typeof item.proposal.arguments?.prompt === "string";
  const hasDetails = canEdit;
  if (item.type === "todo" && v) {
    const decision = v.replyMode === "inline" && !!onReplyToThread;
    const inThread = v.replyMode === "in_thread" && !!d.threadId;
    return <article className="commander-wcard" data-kind="todo" data-todo-kind={v.kind} data-tone={d.tone} aria-label={`To-do to review: ${title}`}>
      <ThreadLine state={v.thread} id={v.thread.id} onOpenThread={onOpenThread} age={age} />
      <div className="commander-wcard-head">
        <span className="commander-wtag" data-tone={d.tone}>{d.tag}</span>
        {v.result?.status && <span className="commander-wstatus">{v.result.status}</span>}
        <ProjectPill name={d.projectName} color={d.projectColor} />
        <LiveChip state={v.thread} />
      </div>
      {also.length > 0 && <p className="commander-walso" title={also.join("\n")}>Also: {also.join(" · ")}</p>}
      {v.userQuestion && <p className="commander-wquestion"><strong>{v.userQuestion}</strong></p>}
      <AskRow ask={v.ask} />
      <ResultRow result={v.result} />
      {v.checks && <p className="commander-wchecks">{v.checks}</p>}
      {d.details.verification.length > 0 && <details className="commander-wdetails">
        <summary>Checks</summary>
        <ul className="commander-checklist" aria-label="Verification">
          {d.details.verification.map((c, i) => <li key={i} data-status={c.status}>
            {c.status === "met" ? <Check size={12} aria-hidden="true" /> : c.status === "missing" ? <X size={12} aria-hidden="true" /> : <CircleHelp size={12} aria-hidden="true" />}
            <span>{c.requirement}{c.evidence ? <em> — {c.evidence}</em> : null}</span><span className="sr-only">{c.status}</span>
          </li>)}
        </ul>
      </details>}
      {decision && <div className="commander-wdecide">
        {v.options.length > 0 && <div className="commander-woptions" role="group" aria-label="Answer options">
          {v.options.map(o => <button key={o} type="button" className="commander-btn commander-woption" data-variant="ghost" disabled={busy} title={o} onClick={() => void sendAnswer(o)}>{o}</button>)}
        </div>}
        <div className="commander-wreply">
          <textarea ref={replyRef} rows={1} aria-label="Answer the thread" placeholder="Answer the thread…" value={reply} disabled={busy} onChange={e => setReply(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendAnswer(reply); } }} />
          <button type="button" className="commander-btn commander-wicon" data-variant="yes" aria-label="Send answer" disabled={busy || !reply.trim()} onClick={() => void sendAnswer(reply)}><ArrowUp size={15} aria-hidden="true" /></button>
        </div>
      </div>}
      {inThread && <div className="commander-winthread">
        <p>This thread is waiting on a question or permission inside the thread.</p>
        {onOpenThread && <button type="button" className="commander-btn" data-variant="yes" onClick={() => onOpenThread(d.threadId!)}>Answer in thread</button>}
      </div>}
      {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
      <TooltipProvider>
        <div className="commander-card-actions commander-wactions">
          <IconAction label="Yes, it's done" tip={v.tips.yes} variant="yes" Icon={Check} disabled={busy} onClick={() => void answerTodo("done")} />
          <IconAction label="Drop it" tip={v.tips.drop} variant="ghost" Icon={Trash2} disabled={busy} onClick={() => void answerTodo("dropped")} />
          {d.threadId && onOpenThread && <IconAction label="Open thread" tip={v.tips.open} variant="ghost" Icon={ArrowUpRight} onClick={() => onOpenThread(d.threadId!)} extra="commander-wopen" />}
        </div>
      </TooltipProvider>
    </article>;
  }
  const linked = d.threadId ? ctx.threadsById[d.threadId] : undefined;
  const linkedState = threadState(linked, now);
  return <article className="commander-wcard" data-kind={d.kind} data-tone={d.tone} aria-label={`Proposal: ${title}`}>
    {linked && <ThreadLine state={linkedState} id={d.threadId} onOpenThread={onOpenThread} age={age} />}
    <div className="commander-wcard-head">
      <span className="commander-wtag" data-tone={d.tone}>{d.tag}</span>
      {d.result?.status && <span className="commander-wstatus">{d.result.status}</span>}
      <ProjectPill name={d.projectName} color={d.projectColor} />
      {linked && <LiveChip state={linkedState} />}
      {!linked && age && <span className="commander-muted commander-wage">{age}</span>}
    </div>
    <div className="commander-wrow"><Clamped text={d.question} strong lines={3} /></div>
    {d.forTodo && <Row label="For to-do" text={d.forTodo} />}
    {d.payload && <Row label={d.payload.label} text={d.payload.text} pre lines={6} />}
    {d.emailSource && <Row label="From an email" text={emailSourceLine(d.emailSource)} />}
    {d.emailSource?.reason.trim() && <Row label="Why suggested" text={d.emailSource.reason.trim()} />}
    <ResultRow result={d.result} />
    {hasDetails && <details className="commander-wdetails">
      <summary>Details</summary>
      {editing && <MessageInput className="commander-card-prompt" aria-label="Task prompt" rows={5} value={prompt} disabled={busy} onValueChange={setPrompt} />}
      {canEdit && <button type="button" className="commander-btn" data-variant="ghost" disabled={busy} aria-pressed={editing} onClick={() => setEditing(v => !v)}><Pencil size={13} aria-hidden="true" />{editing ? "Done editing" : "Edit instructions"}</button>}
      {d.details.verification.length > 0 && <ul className="commander-checklist" aria-label="Verification">
        {d.details.verification.map((v, i) => <li key={i} data-status={v.status}>
          {v.status === "met" ? <Check size={12} aria-hidden="true" /> : v.status === "missing" ? <X size={12} aria-hidden="true" /> : <CircleHelp size={12} aria-hidden="true" />}
          <span>{v.requirement}{v.evidence ? <em> — {v.evidence}</em> : null}</span><span className="sr-only">{v.status}</span>
        </li>)}
      </ul>}
    </details>}
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
    <TooltipProvider>
      <div className="commander-card-actions commander-wactions">
        <IconAction label={d.yesLabel} tip={`${d.yesLabel}. ${d.yes}`} variant="yes" Icon={Check} disabled={busy} onClick={() => void answerProposal(true)} />
        <IconAction label={d.noLabel} tip={`${d.noLabel}. ${d.no}`} variant="ghost" Icon={X} disabled={busy} onClick={() => void answerProposal(false)} />
        {d.threadId && onOpenThread && <IconAction label={d.threadLabel} tip={d.threadLabel} variant="ghost" Icon={ArrowUpRight} onClick={() => onOpenThread(d.threadId!)} extra="commander-wopen" />}
      </div>
    </TooltipProvider>
  </article>;
}
