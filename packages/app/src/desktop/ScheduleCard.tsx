import { useState, type ReactNode } from "react";
import { ChevronRight, MoreHorizontal, Play } from "lucide-react";
import { ProjectPill } from "../ProjectPill";
import { Button } from "@freddai/ui/components/button";
import { Switch } from "@freddai/ui/components/switch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { runLimitReached } from "./schedule-end";
import { absoluteTime, cadenceSummary, lastRunSummary, relativeTime, scheduleStatus } from "./schedule-status";
import type { Schedule, ScheduleModel, ScheduleProblem } from "./types";
import "./ScheduleCard.css";

export type ScheduleCardHealth = "active" | "paused" | "ended" | "failed" | "needs_fixing";
const FAILED_STATES = ["failed", "error", "errored"];
/** True when the schedule's primary agent or model no longer exists. */
export const hasScheduleProblem = (s: Schedule) => !!s.problem;
/** Dot state: a missing agent/model outranks a failed latest run, which outranks "active"; paused and ended stay as they are. */
export function scheduleHealth(s: Schedule): ScheduleCardHealth {
  const status = scheduleStatus(s), last = lastRunSummary(s);
  if (s.problem && status !== "ended") return "needs_fixing";
  return status === "active" && last && FAILED_STATES.includes(last.state) ? "failed" : status;
}
const HEALTH_LABEL: Record<ScheduleCardHealth, string> = { active: "Active", paused: "Paused", ended: "Ended", failed: "Last run failed", needs_fixing: "Needs fixing" };
const PROBLEM_LABEL: Record<ScheduleProblem["kind"], string> = { agent_missing: "Agent removed", model_unavailable: "Model unavailable" };
/** Short label of a model-sequence entry for the "Running on fallback" line. */
const entryLabel = (m: ScheduleModel, accountLabel?: (id: string) => string | undefined) => [accountLabel?.(m.account) || m.account, m.model].filter(Boolean).join(" · ");

const RUN_STATE: Record<string, string> = { done: "Done", failed: "Failed", error: "Failed", errored: "Failed", uncertain: "Interrupted", interrupted: "Interrupted", skipped: "Skipped", missed: "Missed", blocked: "Blocked" };
const runStateLabel = (state: string) => RUN_STATE[state] ?? (state ? state.charAt(0).toUpperCase() + state.slice(1) : "Ran");
export const runCount = (s: Schedule) => s.runs.filter(r => r.session).length;

/** One scheduled task as a compact list row: status, cadence, next run, last result and its actions. Used by Settings > Schedules, the project sidebar and the companion. */
export function ScheduleCard({ schedule: s, projectName, projectColor, projectUppercase, hideProject = false, accountName, compact = false, busy = false, disabled = false, now = Date.now(), threadTitle, richHistory = false, onToggle, onRun, onEdit, onDelete, onOpenThread, onFix, accountLabel, children }: {
  schedule: Schedule; projectName?: string; /** The project's theme colour. */ projectColor?: string; /** Overrides the stored "Uppercase project names" setting. */ projectUppercase?: boolean; hideProject?: boolean; accountName?: string; compact?: boolean;
  /** An action is in flight. */ busy?: boolean; /** The host is not connected: mutations are off. */ disabled?: boolean; now?: number;
  threadTitle?: (id: string) => string | undefined; /** Companion on tablets: run history as compact rows with a status badge and a readable date. Off keeps the plain list the Mac and phone use. */ richHistory?: boolean;
  onToggle: (enable: boolean) => void; onRun: () => void; onEdit: () => void; onDelete: () => void; onOpenThread?: (id: string) => void;
  /** Opens the editor on the broken model entry. Without it the problem is shown but has no Fix button. */ onFix?: () => void; /** Resolves an account id to its display name, for the fallback line. */ accountLabel?: (id: string) => string | undefined;
  /** Extra content below the row, e.g. the delete confirmation. */ children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const status = scheduleStatus(s), health = scheduleHealth(s), last = lastRunSummary(s, now), ended = status === "ended";
  const next = status === "active" ? (s.next_due > 0 ? `Next ${relativeTime(s.next_due, now)}` : "Not scheduled") : ended ? "Ended" : "Paused";
  const nextTip = status === "active" && s.next_due > 0 ? `${absoluteTime(s.next_due, s.timezone)} (${s.timezone})` : null;
  const runs = runCount(s), limit = s.max_runs != null ? `/${s.max_runs}` : "";
  const lastTone = last && FAILED_STATES.includes(last.state) ? "failed" : undefined;
  const nextEl = <span className="sched-next" data-status={status}>{next}</span>;
  const hasHistory = s.runs.length > 0 || !!accountName;
  const historyLabel = s.runs.length ? `Run history (${s.runs.length})` : "Details";
  const sep = <span aria-hidden="true"> · </span>;
  const problem = health === "needs_fixing" ? s.problem : null;
  const fallback = problem && !(problem.entry && problem.entry > 0) ? s.models?.[1] : undefined;
  return <section className="sched-card" data-health={health} data-compact={compact || undefined} data-open={open || undefined} aria-label={s.name}>
    <div className="sched-head">
      <span className="sched-dot" data-health={health} role="img" aria-label={HEALTH_LABEL[health]} title={HEALTH_LABEL[health]} />
      <div className="sched-main">
        <strong className="sched-name" title={s.name}>{s.name}</strong>
        <p className="sched-when">
          <span className="sched-cadence">{cadenceSummary(s.cron)}</span>{sep}
          {nextTip ? <TooltipProvider><Tooltip><TooltipTrigger asChild>{nextEl}</TooltipTrigger><TooltipContent>{nextTip}</TooltipContent></Tooltip></TooltipProvider> : nextEl}
          {last && <>{sep}<span className="sched-last" data-tone={lastTone}>{runStateLabel(last.state)} {last.when}</span></>}
          {runs > 0 && <>{sep}<span className="sched-runs">{runs}{limit} {runs === 1 && !limit ? "run" : "runs"}</span></>}
          {!last && runs === 0 && <>{sep}<span className="sched-last">No runs yet</span></>}
        </p>
      </div>
      {!hideProject && projectName && <ProjectPill className="sched-project" name={projectName} color={projectColor} uppercase={projectUppercase} title={projectName} />}
      <div className="sched-actions">
        <TooltipProvider><Tooltip>
          <TooltipTrigger asChild><span className="sched-run-wrap"><Button size="icon" variant="ghost" aria-label="Run now" disabled={disabled || busy || runLimitReached(s)} onClick={onRun}><Play size={14} aria-hidden="true" /><span className="sched-run-label" aria-hidden="true">Run now</span></Button></span></TooltipTrigger>
          <TooltipContent>Run now</TooltipContent>
        </Tooltip></TooltipProvider>
        <Button size="sm" variant="ghost" className="sched-edit" onClick={onEdit}>Edit</Button>
        <Switch size="sm" checked={status === "active"} disabled={disabled || busy || ended}
          aria-label={`${status === "active" ? "Pause" : "Resume"} ${s.name}`} onCheckedChange={v => onToggle(v)} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button size="icon" variant="ghost" aria-label={`More actions for ${s.name}`}><MoreHorizontal size={16} aria-hidden="true" /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onEdit}>Edit</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" disabled={disabled || busy} onSelect={onDelete}>Delete…</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {hasHistory && <Button size="icon" variant="ghost" className="sched-expand" aria-expanded={open} aria-label={historyLabel} title={historyLabel} onClick={() => setOpen(o => !o)}>
          <ChevronRight size={16} aria-hidden="true" /><span className="sr-only">{historyLabel}</span>
        </Button>}
      </div>
    </div>
    {problem && <div role="alert" className="sched-problem" data-kind={problem.kind}>
      <p className="sched-problem-title"><strong>{PROBLEM_LABEL[problem.kind]}</strong></p>
      <p className="sched-problem-message">{problem.message}</p>
      <p className="sched-problem-hint">{fallback ? `Running on fallback: ${entryLabel(fallback, accountLabel)}` : problem.entry && problem.entry > 0 ? `Fix or remove fallback ${problem.entry + 1}` : "Add a fallback or pick another model"}</p>
      {onFix && <div><Button size="sm" variant="outline" className="sched-fix" disabled={disabled} onClick={onFix}>Fix</Button></div>}
    </div>}
    {children}
    {hasHistory && open && <div className="sched-history">
      <p className="sched-detail-line">{s.timezone}{accountName ? ` · ${accountName}` : ""}{` · ${new Set(s.runs.flatMap(r => r.session ? [r.session] : [])).size} threads`}</p>
      {richHistory ? [...s.runs].sort((a, b) => b.due - a.due).map(r => <div className="schedule-run sched-run-rich" data-state={r.state} key={r.id}>
        <span className="sched-run-badge" data-state={r.state}>{runStateLabel(r.state)}</span>
        <div className="sched-run-body">
          <time dateTime={new Date(r.due).toISOString()}>{new Date(r.due).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</time>
          {(r.reason || r.note) && <p className="sched-run-error" data-failed={FAILED_STATES.includes(r.state) || undefined}>{[r.reason, r.note].filter(Boolean).join(" · ")}</p>}
        </div>
        {r.session && onOpenThread && <Button size="sm" variant="outline" className="sched-run-open" onClick={() => onOpenThread(r.session!)}>Open thread</Button>}
      </div>) : [...s.runs].reverse().map(r => <div className="schedule-run" key={r.id}>
        <span>{new Date(r.due).toLocaleString()} · {r.state}{r.session && ` · ${threadTitle?.(r.session) || "Thread"}`}</span>
        {r.reason && <p>{r.reason}</p>}{r.note && <p>{r.note}</p>}
        {r.session && onOpenThread && <Button size="sm" variant="ghost" onClick={() => onOpenThread(r.session!)}>Open thread</Button>}
      </div>)}
    </div>}
  </section>;
}

/** Shown above a schedule list when at least one schedule's agent or model is gone; the button filters the list to those. */
export function ScheduleProblemBanner({ count, filtered, onToggle }: { count: number; filtered: boolean; onToggle: () => void }) {
  if (!count) return null;
  return <div role="alert" className="sched-problem-banner" data-testid="schedule-problem-banner">
    <span>{count} recurring {count === 1 ? "task needs" : "tasks need"} fixing</span>
    <Button size="sm" variant="outline" onClick={onToggle}>{filtered ? "Show all" : count === 1 ? "Show it" : "Show them"}</Button>
  </div>;
}
