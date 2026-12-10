import { useState } from "react";
import type { Session } from "./types";

/** Any thread shape with a transcript and/or host digest (desktop Session, mobile CompanionThread). */
type ThreadLike = { messages?: Session["messages"]; summary?: Session["summary"] };

/** The thread's latest assistant text: the loaded transcript first, else the host digest for threads whose messages are not open. */
export function lastAssistantText(session: ThreadLike): string {
  for (let i = (session.messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = session.messages![i];
    if (m.role === "assistant" && m.text?.trim()) return m.text;
  }
  return session.summary?.last_assistant_text ?? "";
}

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
const parts = (text: string) => text.replace(/```[\s\S]*?```/g, " ").split(/\n+|(?<=[.!?])\s+/).map(s => s.replace(/^[#>*\-\s]+/, "").replace(/\*\*/g, "").trim()).filter(Boolean);

/**
 * What the user needs to decide from the card alone.
 * doingNow: the opening sentence of the thread's latest assistant text (its TLDR or current step).
 * why: the request's own stated reason; else the closing sentence of that same text (what the agent said just before asking), when it adds to doingNow.
 */
export function approvalThreadContext(session: ThreadLike, explicitWhy?: string | null): { doingNow: string | null; why: string | null } {
  const sentences = parts(lastAssistantText(session));
  const doingNow = sentences[0] ? clip(sentences[0], 220) : null;
  const closing = sentences.length > 1 ? clip(sentences[sentences.length - 1], 220) : null;
  const why = explicitWhy?.trim() ? clip(explicitWhy.trim().replace(/\s+/g, " "), 220) : closing;
  return { doingNow, why: why && why !== doingNow ? why : null };
}

/** Where the request is from and what the thread is doing, shared by the approval toast and the Details modal. */
export function ApprovalContext({ title, projectName, doingNow, why, onOpenThread }: {
  /** Omit when the surrounding dialog already shows the title. */
  title?: string; projectName?: string | null; doingNow: string | null; why: string | null; onOpenThread?: () => void;
}) {
  return <div className="approval-context">
    {(title || projectName) && <div className="approval-context-from">
      {title && (onOpenThread
        ? <button type="button" className="approval-toast-thread" title={title} onClick={onOpenThread}>{title}</button>
        : <span className="approval-context-title" title={title}>{title}</span>)}
      {projectName && <span className={`approval-context-project${title ? "" : " approval-context-project-alone"}`} data-testid="approval-project">{projectName}</span>}
    </div>}
    {doingNow && <p className="approval-context-now" data-testid="approval-doing-now">{doingNow}</p>}
    {why && <p className="approval-context-why" data-testid="approval-why">{why}</p>}
  </div>;
}

/** A monospace command collapsed to about three lines, with a toggle only when it is long. */
export function CollapsibleCommand({ text, className = "approval-command" }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 180 || text.split("\n").length > 3;
  return <div className="approval-command-wrap">
    <pre className={className} data-clamped={long && !open ? "" : undefined}><code>{text}</code></pre>
    {long && <button type="button" className="approval-more" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? "Show less" : "Show more"}</button>}
  </div>;
}
