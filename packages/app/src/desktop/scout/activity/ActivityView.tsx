import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import type { NotePass, Proposal, ScoutAutoApi } from "../auto-api";
import type { SyncUi } from "../inflow/sync";
import type { ScoutState } from "../types";
import { activitySummary, buildActivity, filterActivity, NO_FILTER, type ActivityFilter, type ActivityRow } from "./activity-model";
import { STEP_WAITS_READ } from "../rules/run-log-model";
import { InboxChip, InboxEmpty, useInboxScope } from "../InboxFilter";
import "../overview/overview.css";
import "./activity.css";

const PAGE = 50;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const when = (at: number) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

export interface ActivityViewProps {
  state: ScoutState;
  /** Host client. Both calls run without a bucket id, so one request each covers every bucket. */
  api: Pick<ScoutAutoApi, "proposals" | "notePasses">;
  /** Sample data: show these proposals and never call the host. */
  sampleProposals?: Proposal[];
  /** The latest mail sync and when it ended; shown as a row at the time it happened. */
  sync?: SyncUi;
  syncAt?: number;
  /** Bump to reload. */
  refreshKey?: number;
  onOpenBucket: (bucketId: string) => void;
}

function ErrorBlock({ errors }: { errors: string[] }) {
  const [open, setOpen] = useState(false);
  const [copyError, setCopyError] = useState<string | undefined>();
  const text = errors.join("\n\n");
  const copy = () => {
    setCopyError(undefined);
    const write = navigator.clipboard?.writeText(text);
    if (!write) { setCopyError("Copying is not available here. Select the text instead."); return; }
    write.catch(e => { console.error("scout-activity.copy_failed", { message: msg(e) }); setCopyError(`Could not copy: ${msg(e)}`); });
  };
  return (
    <div className="act-err" data-testid="activity-error">
      <button type="button" className="act-err-toggle" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className="act-err-first">{errors[0]!.split("\n")[0]}</span>
        <span className="sov-muted">{open ? "Hide full error" : errors.length > 1 ? `Show full error (${errors.length})` : "Show full error"}</span>
      </button>
      {open && (
        <div className="act-err-body">
          <pre className="act-err-text" data-testid="activity-error-text" tabIndex={0}>{text}</pre>
          <Button size="sm" variant="outline" onClick={copy}>Copy error</Button>
          {copyError && <span role="alert" className="act-err-first">{copyError}</span>}
        </div>
      )}
    </div>
  );
}

function Row({ row, onOpenBucket }: { row: ActivityRow; onOpenBucket: (id: string) => void }) {
  /** With several inboxes the chip names the row's inbox (nothing under a picked inbox: the filter says it). With one inbox the plain mailbox label stays. */
  const chips = useInboxScope().options.length >= 2;
  return (
    <li className="act-row" data-testid={`activity-row-${row.id}`} data-failed={row.errors.length > 0 ? "true" : undefined}>
      <div className="act-head">
        <span className="sov-muted act-time">{row.at ? when(row.at) : "Just now"}</span>
        {row.bucketId
          ? <button type="button" className="act-bucket" onClick={() => onOpenBucket(row.bucketId!)} aria-label={`Open bucket ${row.bucketName}`}>{row.bucketName}</button>
          : <span className="act-bucket-plain">{row.bucketName}</span>}
        {chips ? <InboxChip sourceId={row.sourceId} /> : row.sourceLabel && <span className="sov-muted">{row.sourceLabel}</span>}
      </div>
      {(row.sender || row.subject) && <div className="act-item">{row.sender && <span className="act-sender">{row.sender}</span>}{row.subject && <span className="sov-muted">{row.subject}</span>}</div>}
      <div className="sov-muted">{row.how}</div>
      {row.steps.length > 0 && (
        <ul className="act-steps" aria-label="Steps">
          {row.steps.map(s => <li key={s.id} className="act-step" data-state={s.state}>{s.label}: {s.state === "waiting_read" ? STEP_WAITS_READ : s.state === "running" && s.note ? s.note : s.state}{s.state !== "running" && s.note ? ` (${s.note})` : ""}{s.summary ? ` · ${s.summary}` : ""}</li>)}
        </ul>
      )}
      {row.errors.length > 0 && <ErrorBlock errors={row.errors} />}
    </li>
  );
}

/** Everything Scout did, across all buckets, newest first. Load failures show on the page; they never turn into an empty list. */
export function ActivityView({ state, api, sampleProposals, sync, syncAt, refreshKey = 0, onOpenBucket }: ActivityViewProps) {
  const [proposals, setProposals] = useState<Proposal[] | undefined>(sampleProposals);
  const [passes, setPasses] = useState<NotePass[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [loading, setLoading] = useState(!sampleProposals);
  const [filter, setFilter] = useState<ActivityFilter>(NO_FILTER);
  const [shown, setShown] = useState(PAGE);

  const load = useCallback(async () => {
    if (sampleProposals) { setProposals(sampleProposals); setErrors([]); setLoading(false); return; }
    setLoading(true); setErrors([]);
    const [pr, np] = await Promise.allSettled([api.proposals({}), api.notePasses({})]);
    const problems: string[] = [];
    if (pr.status === "fulfilled") setProposals(pr.value.proposals);
    else { console.error("scout-activity.proposals_failed", { message: msg(pr.reason) }); problems.push(`Could not load runs: ${msg(pr.reason)}`); }
    if (np.status === "fulfilled") setPasses(np.value.passes);
    else { console.error("scout-activity.note_passes_failed", { message: msg(np.reason) }); problems.push(`Could not load note updates: ${msg(np.reason)}`); }
    setErrors(problems); setLoading(false);
  }, [api, sampleProposals]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const { selected: inbox, options } = useInboxScope();
  const rows = useMemo(() => buildActivity({ proposals: proposals ?? [], passes, buckets: state.buckets.buckets, items: state.items.items, sources: state.items.sources, sync, syncAt, inbox }), [proposals, passes, state, sync, syncAt, inbox]);
  const visible = useMemo(() => filterActivity(rows, filter), [rows, filter]);
  const summary = useMemo(() => activitySummary(rows), [rows]);
  const bucketsWithRows = useMemo(() => state.buckets.buckets.filter(b => !b.suggested || rows.some(r => r.bucketId === b.id)), [state, rows]);
  const set = (patch: Partial<ActivityFilter>) => { setFilter(f => ({ ...f, ...patch })); setShown(PAGE); };

  return (
    <div className="sov act" data-testid="activity-view">
      <header className="act-top">
        <h3>Activity</h3>
        <p className="sov-muted" data-testid="activity-summary" role="status">
          {summary.last ? `Last action ${when(summary.last.at)} in ${summary.last.bucketName}` : loading ? "Loading…" : "No actions yet"}
          {` · ${summary.errorCount} ${summary.errorCount === 1 ? "error" : "errors"}`}
        </p>
      </header>
      {errors.map(e => <div key={e} className="act-load-err" role="alert" data-testid="activity-load-error"><span>{e}</span><Button size="sm" variant="outline" onClick={() => void load()}>Retry</Button></div>)}
      <div className="act-controls">
        <div className="act-seg" role="group" aria-label="Show">
          <button type="button" aria-pressed={!filter.errorsOnly} onClick={() => set({ errorsOnly: false })}>All</button>
          <button type="button" aria-pressed={filter.errorsOnly} onClick={() => set({ errorsOnly: true })}>Errors only</button>
        </div>
        <select className="act-select" aria-label="Filter by bucket" value={filter.bucketId} onChange={e => set({ bucketId: e.target.value })}>
          <option value="">All buckets</option>
          {bucketsWithRows.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
        <input className="act-search" type="search" aria-label="Search activity" placeholder="Search sender, subject, error…" value={filter.query} onChange={e => set({ query: e.target.value })} />
      </div>
      {loading && rows.length === 0 && <p className="sov-muted">Loading…</p>}
      {!loading && errors.length === 0 && rows.length === 0 && (options.some(o => o.id === inbox)
        ? <InboxEmpty what="activity" testId="activity-inbox-empty" />
        : <p className="sov-muted" data-testid="activity-empty">Nothing has run yet</p>)}
      {rows.length > 0 && visible.length === 0 && <p className="sov-muted" data-testid="activity-no-match">Nothing matches these filters.</p>}
      {visible.length > 0 && <ul className="act-list">{visible.slice(0, shown).map(r => <Row key={r.id} row={r} onOpenBucket={onOpenBucket} />)}</ul>}
      {visible.length > shown && <div><Button size="sm" variant="ghost" onClick={() => setShown(n => n + PAGE)}>Show more</Button></div>}
    </div>
  );
}
