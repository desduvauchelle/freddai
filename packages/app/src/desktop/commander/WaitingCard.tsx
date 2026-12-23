import { MessageInput } from "../../conversation/MessageComposer";
import { haptic } from "../../mobile/native-shell";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowUp, ArrowUpRight, Check, CircleAlert, CircleHelp, Pencil, Trash2, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { commanderApi, type Proposal } from "./api";
import { msg } from "./CommanderMemory";
import { ApprovalCard } from "./ApprovalCard";
import { ProjectPill } from "../../ProjectPill";
import { ResultMarkdown } from "./ResultMarkdown";
import { describeWaiting, emailSourceLine, startLevelLabel, relativeAge, threadState, type ThreadState, type WaitingContext, type WaitingItem, type WaitingThread } from "./describeWaiting";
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

/** One card for a pending proposal: what was asked, the actual question, and what each answer does. (To-dos for review are plain Board rows, not cards.) */
export function WaitingCard({ item, ctx, onDecided, onOpenThread, now, scopeProject }: {
  item: WaitingItem; ctx: WaitingContext;
  /** Proposal answered (approved, declined or failed): the parent keeps showing the outcome. */
  onDecided?: (p: Proposal) => void;
  onOpenThread?: (id: string) => void; now?: number;
  /** The manager whose store holds this item. Answers must be sent to that store; omit for Master Chief. */ scopeProject?: string;
}) {
  const d = describeWaiting(item, ctx, now);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const original = d.details.prompt ?? "";
  const [editing, setEditing] = useState(false), [prompt, setPrompt] = useState(original);
  const age = relativeAge(d.at, now);
  const title = item.type === "proposal" ? item.proposal.summary : item.todo.title;

  async function answerProposal(approve: boolean, permissionMode?: "ask") {
    if (item.type !== "proposal") return;
    haptic();
    setBusy(true); setError("");
    try {
      const edited = approve && editing && prompt !== original ? prompt : undefined;
      const result = await (permissionMode ? commanderApi.proposalRespond(item.proposal.id, approve, edited, scopeProject, { permissionMode })
        : scopeProject ? commanderApi.proposalRespond(item.proposal.id, approve, edited, scopeProject) : commanderApi.proposalRespond(item.proposal.id, approve, edited));
      setEditing(false); onDecided?.(result);
    } catch (e) { setError(`Couldn't send your answer: ${msg(e)}`); } finally { setBusy(false); }
  }
  const canEdit = item.type === "proposal" && item.proposal.tool === "freddai_start_task" && typeof item.proposal.arguments?.prompt === "string";
  const hasDetails = canEdit;
  const level = item.type === "proposal" ? startLevelLabel(item.proposal) : null;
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
    {level && item.type === "proposal" && <div className="commander-wrow commander-wlevel"><span className="commander-wlabel">Starts with</span><span className="commander-chip" data-level={item.proposal.permission_mode}>{level}</span></div>}
    {hasDetails && <details className="commander-wdetails">
      <summary>Details</summary>
      {editing && <MessageInput className="commander-card-prompt" aria-label="Task prompt" rows={5} value={prompt} disabled={busy} onValueChange={setPrompt} />}
      {canEdit && <button type="button" className="commander-btn" data-variant="ghost" disabled={busy} aria-pressed={editing} onClick={() => { haptic(); setEditing(v => !v); }}><Pencil size={13} aria-hidden="true" />{editing ? "Done editing" : "Edit instructions"}</button>}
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
        {item.type === "proposal" && item.proposal.permission_mode === "bypass" && <button type="button" className="commander-link" disabled={busy} onClick={() => void answerProposal(true, "ask")}>Start with Ask instead</button>}
        {d.threadId && onOpenThread && <IconAction label={d.threadLabel} tip={d.threadLabel} variant="ghost" Icon={ArrowUpRight} onClick={() => onOpenThread(d.threadId!)} extra="commander-wopen" />}
      </div>
    </TooltipProvider>
  </article>;
}
