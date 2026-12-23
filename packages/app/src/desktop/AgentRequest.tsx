import { ArrowUpRight, Check, ShieldCheck, X } from "lucide-react";
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { ScrollArea } from "@freddai/ui/components/scroll-area";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { isCarriedOver, type Pending } from "./types";
import { CollapsibleCommand } from "./ApprovalContext";
import { haptic } from "../mobile/native-shell";
export type RequestQuestion = { id?: string; question: string; header?: string; options?: { label: string; description?: string }[] };
/** What a pending request is asking, derived once so the inline card and the approval toast word it identically. */
export function describeRequest(pending: Pending, provider: string) {
  const raw = ((provider !== "claude" ? pending.params : pending.request?.input) || {}) as Record<string, unknown>;
  const questions = (Array.isArray(raw.questions) ? raw.questions : []) as RequestQuestion[];
  const isElicitation = provider === "codex" && pending.method === "mcpServer/elicitation/request";
  const isQuestion = provider === "codex" ? pending.method === "item/tool/requestUserInput" : pending.request?.tool_name === "AskUserQuestion";
  const reason = isElicitation && typeof raw.message === "string" ? raw.message : typeof raw.reason === "string" ? raw.reason : typeof raw.justification === "string" ? raw.justification : "The agent needs your permission to continue.";
  /** The request's own stated reason (not the generic fallback), when there is one. */
  const why = [raw.reason, raw.justification, raw.description, isElicitation ? raw.message : null].find((v): v is string => typeof v === "string" && !!v.trim()) ?? null;
  const command = typeof raw.command === "string" ? raw.command : Array.isArray(raw.command) ? raw.command.join(" ") : Array.isArray(raw.proposedExecpolicyAmendment) ? raw.proposedExecpolicyAmendment.join(" ") : null;
  const tool = pending.request?.tool_name || (pending.method?.includes("commandExecution") ? "Run command" : pending.method?.includes("fileChange") ? "Change files" : isElicitation && typeof raw.serverName === "string" ? raw.serverName : "Use tool");
  return { raw, questions, isElicitation, isQuestion, reason, why, command, tool, carried: isCarriedOver(pending), heading: isQuestion ? "Your input is needed" : "Approval needed" };
}
/** Icon-only button with a tooltip and the same text as its accessible name. Carries its own provider so it works anywhere (desktop, toast, mobile). */
export function IconAction({ label, icon, variant = "outline", size = "icon", className, ...props }: { label: string; icon: ReactNode; variant?: ComponentProps<typeof Button>["variant"]; size?: ComponentProps<typeof Button>["size"] } & Omit<ComponentProps<typeof Button>, "variant" | "size" | "children" | "aria-label">) {
  return <TooltipProvider><Tooltip>
    <TooltipTrigger asChild><Button type="button" variant={variant} size={size} aria-label={label} className={`approval-icon-button${className ? ` ${className}` : ""}`} {...props}>{icon}</Button></TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip></TooltipProvider>;
}

export function Permission({
  pending,
  provider,
  onReply,
  context,
  onOpenThread,
}: {
  pending: Pending;
  provider: string;
  /** Where the request is from and what the thread is doing; replaces the generic reason line. */
  context?: ReactNode;
  /** Adds an "Open thread" icon to the action row. */
  onOpenThread?: () => void;
  onReply: (allow: boolean, answers: Record<string, unknown>, scope?: "session") => void | Promise<unknown>;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [decision, setDecision] = useState<{ allow: boolean; sent: boolean; scope?: "session" } | null>(null);
  const [error, setError] = useState("");
  const locked = useRef(false);
  async function reply(allow: boolean, values: Record<string, unknown>, scope?: "session") {
    if (locked.current) return;
    locked.current = true;
    haptic(); // Allow / decline / send answers; a no-op outside the native shell.
    setError(""); setDecision({ allow, sent: false, scope });
    try {
      await (scope ? onReply(allow, values, scope) : onReply(allow, values));
      setDecision({ allow, sent: true, scope });
    } catch (e) {
      locked.current = false; setDecision(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  if (decision) return <section className="approval-card" aria-label="Agent request"><p role="status">{decision.allow ? (pending.method === "item/tool/requestUserInput" || pending.request?.tool_name === "AskUserQuestion" ? "Answers submitted" : decision.scope === "session" ? (pending.freddai?.schedule_scope ? "Allowed for this schedule" : "Allowed for this session") : "Allowed once") : "Declined"}{decision.sent ? (isCarriedOver(pending) && decision.allow ? " · Resuming the agent…" : isCarriedOver(pending) ? "" : " · Waiting for agent…") : " · Sending…"}</p></section>;
  const { raw, questions, isElicitation, isQuestion, reason, command, carried, tool, heading } = describeRequest(pending, provider);
  const schema = (raw.requestedSchema || {}) as { properties?: Record<string, { type?: string; title?: string; description?: string; enum?: unknown[] }>; required?: string[] };
  const fields = Object.entries(schema.properties || {});
  const simpleForm = fields.every(([, field]) => ["string", "boolean", "number", "integer"].includes(field.type || ""));
  const allowDisabled = isQuestion && (!questions.length || questions.some((q) => !answers[q.id || q.question]?.trim()));
  // The host can only remember tool/command/file approvals (not questions or form elicitations), and a
  // request carried over a restart has no live process to grant a session scope to.
  const mcpToolApproval = isElicitation && (raw._meta as { codex_approval_kind?: string } | undefined)?.codex_approval_kind === "mcp_tool_call";
  const sessionScopeUnavailable = pending.freddai?.session_scope_unavailable;
  const safeguard = pending.freddai?.safeguard;
  const canAllowForSession = !isQuestion && !carried && (!isElicitation || mcpToolApproval);
  // A run of a schedule: the host remembers an allowed kind for the schedule's later runs until its prompt changes.
  const scheduleScope = !!pending.freddai?.schedule_scope;
  const sessionScopeDescription = scheduleScope
    ? "Allows later requests of the same kind in this run and in this schedule's future runs, until the schedule's prompt changes."
    : mcpToolApproval
    ? `Allows later tool approvals from ${tool} in this conversation until the provider session changes or Freddai’s host restarts.`
    : "Allows later requests of the same kind in this session.";
  async function allow(scope?: "session") {
    if (isElicitation) {
      try {
        if (simpleForm && schema.required?.some((key) => !answers[key])) throw new Error("Complete the required fields.");
        const content: unknown = simpleForm ? Object.fromEntries(fields.filter(([key]) => answers[key] !== undefined && answers[key] !== "").map(([key, field]) => [key, field.type === "boolean" ? answers[key] === "true" : field.type === "number" || field.type === "integer" ? Number(answers[key]) : answers[key]])) : JSON.parse(answers.__mcp || "{}");
        if (!content || typeof content !== "object" || Array.isArray(content)) throw new Error("Enter a JSON object for this request.");
        await reply(true, content as Record<string, unknown>, scope);
      } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
      return;
    }
    await reply(
      true,
      provider === "codex" && isQuestion
        ? Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, { answers: [v] }]))
        : answers,
      scope,
    );
  }
  return (
    <section className="approval-card" aria-label="Agent request">
      <header className="approval-heading">
        <ShieldCheck size={18} aria-hidden="true" />
        <strong>{heading}</strong>
        {!isQuestion && <span>{tool}</span>}
      </header>
      {carried && <p className="approval-carried" role="note">Asked before Freddai restarted. The agent stopped while waiting; {isQuestion ? "sending your answers" : "allowing"} resumes it and nothing ran yet.</p>}
      {context}
      {!isQuestion && safeguard && <div className="approval-safeguard" data-testid="scout-safeguard">
        <p>Held by Scout: waiting for your OK</p>
        <p><strong>{safeguard.title}</strong></p>
        <ScrollArea orientation="both" viewportProps={{ style: { maxHeight: 240 }, "aria-label": "Held action details" }}><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "text" }}>{safeguard.details}</pre></ScrollArea>
      </div>}
      {!isQuestion && !context && !safeguard && <p>{reason}</p>}
      {isElicitation && raw.mode === "url" && typeof raw.url === "string" && /^https?:\/\//i.test(raw.url) && <a href={raw.url} target="_blank" rel="noreferrer">Open request</a>}
      {isElicitation && simpleForm && fields.map(([key, field]) => <label key={key}>
        {field.title || key}{schema.required?.includes(key) ? " (required)" : ""}
        {field.description && <p>{field.description}</p>}
        {field.type === "boolean" || field.enum ? <select aria-label={field.title || key} value={answers[key] ?? ""} onChange={(e) => setAnswers((a) => ({ ...a, [key]: e.target.value }))}>
          <option value="">Choose…</option>
          {(field.enum || [true, false]).map((value) => <option key={String(value)} value={String(value)}>{String(value)}</option>)}
        </select> : <Input aria-label={field.title || key} type={field.type === "string" ? "text" : "number"} step={field.type === "integer" ? 1 : "any"} value={answers[key] || ""} onChange={(e) => setAnswers((a) => ({ ...a, [key]: e.target.value }))} />}
      </label>)}
      {isElicitation && !simpleForm && <label>Response (JSON object)<textarea aria-label="MCP response" placeholder="{}" value={answers.__mcp || ""} onChange={(e) => setAnswers({ __mcp: e.target.value })} /></label>}
      {isQuestion ? (
        questions.map((q, i) => (
          <fieldset key={i}>
            <legend>{q.question}</legend>
            {q.options?.map((o) => (
              <Button
                type="button"
                variant="outline"
                key={o.label}
                aria-pressed={answers[q.id || q.question] === o.label}
                onClick={() => {
                  haptic();
                  setAnswers((a) => ({ ...a, [q.id || q.question]: o.label }));
                }}
              >
                {o.label}
              </Button>
            ))}
            <Input
              aria-label={q.question}
              placeholder="Or type an answer"
              value={answers[q.id || q.question] || ""}
              onChange={(e) =>
                setAnswers((a) => ({
                  ...a,
                  [q.id || q.question]: e.target.value,
                }))
              }
            />
          </fieldset>
        ))
      ) : (
        <>
          {command && <CollapsibleCommand text={command} />}
          {typeof raw.cwd === "string" && <p className="approval-directory">In {raw.cwd}</p>}
          {Object.keys(raw).some(k => !["command", "cwd", "reason", "justification", "description"].includes(k)) && <details className="approval-details">
            <summary>Technical details</summary>
            <ScrollArea orientation="both" viewportProps={{ style: { maxHeight: 240 }, "aria-label": "Agent request details" }}><pre>{JSON.stringify(raw, null, 2)}</pre></ScrollArea>
          </details>}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {canAllowForSession && (sessionScopeUnavailable || mcpToolApproval || scheduleScope) && <p role="note">{sessionScopeUnavailable || sessionScopeDescription}</p>}
      <div className="approval-actions">
        {!isQuestion && !carried
          ? <IconAction label="Allow once" variant="default" icon={<Check size={16} aria-hidden="true" />} onClick={() => void allow()} disabled={allowDisabled} />
          : <Button onClick={() => void allow()} disabled={allowDisabled}>
            {isQuestion ? (carried ? "Send answers and resume" : "Send answers") : "Allow and resume"}
          </Button>}
        {!isQuestion && (
          <IconAction label="Decline" icon={<X size={16} aria-hidden="true" />} onClick={() => void reply(false, {})} />
        )}
        {onOpenThread && <IconAction label="Open thread" variant="ghost" icon={<ArrowUpRight size={16} aria-hidden="true" />} onClick={onOpenThread} />}
        {canAllowForSession && (
          <Button variant="outline" onClick={() => void allow("session")} disabled={allowDisabled || !!sessionScopeUnavailable} title={sessionScopeUnavailable || sessionScopeDescription}>
            {scheduleScope ? "Allow for this schedule" : "Allow for this session"}
          </Button>
        )}
      </div>
    </section>
  );
}

/** A pending request `Permission` has nothing to show for: no tool name and no request method. Null when it can be rendered. */
export function unrenderablePending(pending: Pending): string | null {
  if (pending.method || pending.request?.tool_name) return null;
  return pending.request?.subtype || "unknown request";
}

/** The answerable card at the end of a thread's own conversation. A request this build cannot render is named loudly instead of leaving the thread silently waiting. */
export function ThreadPendingRequest({ threadId, pending, provider, onRespond }: {
  threadId: string; pending: Pending; provider: string;
  onRespond: (allow: boolean, answers: Record<string, unknown>, scope?: "session") => void | Promise<unknown>;
}) {
  const unrenderable = unrenderablePending(pending);
  const requestId = JSON.stringify(pending.request_id ?? pending.id ?? null);
  useEffect(() => {
    if (unrenderable) console.error(JSON.stringify({ event: "thread.pending.unrenderable", threadId, requestId, type: unrenderable, method: pending.method ?? null, subtype: pending.request?.subtype ?? null, tool: pending.request?.tool_name ?? null }));
  }, [unrenderable, threadId, requestId, pending.method, pending.request?.subtype, pending.request?.tool_name]);
  if (unrenderable) return <p className="approval-card approval-unrenderable" role="alert" data-testid="pending-unrenderable">Approval needed: {pending.method || pending.request?.tool_name || unrenderable} — this request type can't be answered here.</p>;
  return <Permission key={`${threadId}:${requestId}`} pending={pending} provider={provider} onReply={onRespond} />;
}
