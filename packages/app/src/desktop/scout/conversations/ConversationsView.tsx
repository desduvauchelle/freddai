import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import { labelStatus } from "../../ThreadStatus";
import { relTime } from "../overview/overview-model";
import type { NotePass, Proposal, ScoutAutoApi } from "../auto-api";
import type { ScoutState } from "../types";
import { conversationRows, quietGroups, threadInboxes, type ConversationRow, type ConversationSession } from "./conversations-model";
import { InboxChip, InboxEmpty, useInboxScope } from "../InboxFilter";
import type { BucketScheduleSource } from "../../../scoutBucketThreads";
import { inboxMatchesSource } from "../inbox-filter";
import "../inflow/inflow.css";
import "../activity/activity.css";
import "./conversations.css";

const SUBTITLE = "Agent threads that Scout's automation started: bucket runs, skills and scheduled bucket checks. Quiet ones are kept out of your normal thread list.";
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface ConversationsViewProps {
  sessions: readonly ConversationSession[];
  /** The host's schedules: a thread of a schedule whose prompt runs a Scout bucket skill is listed here too (label "Schedule"). */
  schedules?: BucketScheduleSource;
  now: number;
  onOpenThread?: (id: string) => void;
  /** Scout's data and the host client, to trace each thread to the inbox of the email it worked on. Without them no thread has an inbox (all show under "All" only). */
  state?: ScoutState;
  api?: Pick<ScoutAutoApi, "proposals" | "notePasses">;
  /** Sample data: use these proposals and never call the host. */
  sampleProposals?: Proposal[];
}

/** The "Automation threads" page (was "Conversations"): every thread Scout's automation started (runs and skills), newest first. They are hidden from the general thread lists. */
export function ConversationsView({ sessions, schedules, now, onOpenThread, state, api, sampleProposals }: ConversationsViewProps) {
  const rows = useMemo(() => conversationRows(sessions, schedules), [sessions, schedules]);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set());
  const { selected, options } = useInboxScope();
  const [proposals, setProposals] = useState<Proposal[]>(sampleProposals ?? []);
  const [passes, setPasses] = useState<NotePass[]>([]);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const load = useCallback(async () => {
    if (sampleProposals) { setProposals(sampleProposals); return; }
    if (!api) return;
    const [pr, np] = await Promise.allSettled([api.proposals({}), api.notePasses({})]);
    const problems: string[] = [];
    if (pr.status === "fulfilled") setProposals(pr.value.proposals); else { console.error("scout-conversations.proposals_failed", { message: msg(pr.reason) }); problems.push(`Could not load the runs behind these threads: ${msg(pr.reason)}`); }
    if (np.status === "fulfilled") setPasses(np.value.passes); else { console.error("scout-conversations.note_passes_failed", { message: msg(np.reason) }); problems.push(`Could not load note updates: ${msg(np.reason)}`); }
    setLoadErrors(problems);
  }, [api, sampleProposals]);
  useEffect(() => { void load(); }, [load]);
  const inboxOf = useMemo(() => threadInboxes({ proposals, passes, items: state?.items.items ?? [], buckets: state?.buckets.buckets ?? [] }), [proposals, passes, state]);
  const picked = options.some(o => o.id === selected);
  const visible = useMemo(() => rows.filter(r => inboxMatchesSource(selected, inboxOf.get(r.id))), [rows, selected, inboxOf]);
  const intro = <div className="conv-intro"><h3>Automation threads</h3><p data-testid="conversations-subtitle">{SUBTITLE}</p></div>;
  const errors = loadErrors.map(e => <div key={e} className="act-load-err" role="alert" data-testid="conversations-load-error"><span>{e}</span><Button size="sm" variant="outline" onClick={() => void load()}>Retry</Button></div>);
  if (!rows.length) return <div className="conv">{intro}{errors}<div className="scout-placeholder" data-testid="conversations-empty">No automation threads yet.</div></div>;
  if (!visible.length && picked) return <div className="conv">{intro}{errors}<InboxEmpty what="automation threads" testId="conversations-inbox-empty" /></div>;
  const bucketName = (id?: string) => (id ? state?.buckets.buckets.find(b => b.id === id)?.name ?? id : undefined);
  const groups = quietGroups(visible, state?.buckets.buckets);
  const toggle = (id: string) => setOpenGroups(old => { const next = new Set(old); if (!next.delete(id)) next.add(id); return next; });
  const row = (r: ConversationRow) => (
    <li key={r.id} className="ifc-nb-row" data-testid={`conversation-${r.id}`}>
      <button type="button" className="ifc-nb-open" disabled={!onOpenThread} onClick={() => onOpenThread?.(r.id)}>
        <span className="ifc-nb-text"><span className="ifc-nb-subject">{r.title}</span></span>
        <InboxChip sourceId={inboxOf.get(r.id)} />
        <span className="ifc-nb-date">{[r.kindLabel, bucketName(r.bucketId), labelStatus(r.status)].filter(Boolean).join(" · ")}</span>
        <span className="ifc-nb-date">{relTime(r.updated, now)}</span>
      </button>
    </li>
  );
  return (
    <div className="conv">
    {intro}
    {errors}
    <div className="ifc-card ifc-nb" data-testid="conversations-view">
      <div className="ifc-nb-rows">
        <ul className="ifc-nb-list" aria-label="Automation threads">
          {visible.filter(r => !r.quiet).map(row)}
          {groups.map(g => {
            const open = openGroups.has(g.bucketId);
            return <li key={`quiet-${g.bucketId}`} className="ifc-nb-row conv-quiet" data-testid={`quiet-checks-${g.bucketId}`}>
              <button type="button" className="ifc-nb-open conv-quiet-toggle" data-testid="quiet-checks-toggle" aria-expanded={open} onClick={() => toggle(g.bucketId)}>
                <span className="conv-quiet-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
                <span className="ifc-nb-text"><span className="ifc-nb-subject">{g.rows.length} quiet {g.rows.length === 1 ? "check" : "checks"}</span></span>
                <span className="ifc-nb-date">Schedule · {g.name} · no important updates</span>
              </button>
            </li>;
          })}
        </ul>
        {groups.map(g => openGroups.has(g.bucketId) && <ul key={`quiet-list-${g.bucketId}`} className="ifc-nb-list conv-quiet-list" aria-label={`Quiet checks: ${g.name}`}>{g.rows.map(row)}</ul>)}
      </div>
    </div>
    </div>
  );
}
