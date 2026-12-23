import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowRight, TriangleAlert } from "lucide-react";
import type { InflowCheck as InflowCheckData, ScoutState } from "../types";
import type { ProposalView } from "../proposals/proposals-model";
import { fmtAgo, fmtDuration, fmtEyebrow, pct } from "./inflow-model";
import { handledCaption, nextMidnight, sortedCaption, sourcesCaption, todaySummary, toCheckCaption } from "./today-model";
import { retriesScheduled, UnsubscribeStatus, type MutedApi } from "./UnsubscribeStatus";
import "./inflow.css";

export interface InflowSummaryProps {
  state: ScoutState;
  now: number;
  check: InflowCheckData;
  /** Open emails from before this check's window; mentioned in the lede when non-zero. */
  earlier?: number;
  /** Rendered under the "Time saved today" card (the inbox view puts "Finish inflow" here). */
  action?: ReactNode;
  /** Executed and failed host proposals (any age); the header counts today's. Absent = no host data, so only inbox items count. */
  proposals?: readonly ProposalView[];
  /** Set when the proposal history could not be loaded: the header says its numbers may be low. */
  proposalsError?: string;
  /** Opens a bucket's run log (the bucket page). Shown on the failure line when the app can open it. */
  onOpenBucket?(bucketId: string): void;
  /** Host client for the muted-senders list; defaults to the real host. Not asked in sample mode. */
  mutedApi?: MutedApi;
}

/** The inflow headline (today: local midnight to now), "Time saved today" card, five-stage pipeline and progress bar. Shared by the classic check and the inbox view. */
export function InflowSummary({ state, now, check, earlier = 0, action, proposals, proposalsError, onOpenBucket, mutedApi }: InflowSummaryProps) {
  // `now` can be a value captured when the screen opened: a timer at local midnight moves "today" on without a state change.
  const [clock, setClock] = useState<number | undefined>();
  const effNow = clock !== undefined && clock > now ? clock : now;
  useEffect(() => {
    const t = setTimeout(() => setClock(Date.now()), Math.max(1000, nextMidnight(effNow) - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [effNow]);
  const t = useMemo(() => todaySummary(state, check, proposals ?? [], effNow), [state, check, proposals, effNow]);
  const barTotal = t.handled + t.waiting + t.toCheck;
  const stages = [
    { key: "in", label: "In", n: t.in, cap: sourcesCaption(t) },
    { key: "sorted", label: "Sorted", n: t.sorted, cap: sortedCaption(t) },
    { key: "handled", label: "Handled", n: t.handled, cap: handledCaption(t) },
    { key: "waiting", label: "Waiting", n: t.waiting, cap: "on others, I nudge after 2 days" },
    { key: "tocheck", label: "To check", n: t.toCheck, cap: toCheckCaption(t) },
  ];
  const f = t.failures;
  const saved = (
    <div className="ifc-saved">
      <div className="ifc-eyebrow">Time saved today</div>
      <div className="ifc-saved-n">{fmtDuration(check.timeSavedMinutes ?? 0)}</div>
      <div className="ifc-muted">Last sync {fmtAgo(now, state.items.lastSyncedAt)}</div>
    </div>
  );
  return (
    <div className="ifs" data-testid="inflow-summary">
      <header className="ifc-head">
        <div className="ifc-head-text">
          <div className="ifc-eyebrow">{fmtEyebrow(effNow)}</div>
          <h1 className="ifc-title">{t.in} came in today. {t.handled} handled. <em>{t.toCheck} to double-check.</em></h1>
          <p className="ifc-lede">{t.waiting} more are waiting on other people, and I follow up on those. Below are my calls on what&apos;s left, for you to confirm.{earlier > 0 && ` ${earlier} of these are from before your last look.`}</p>
        </div>
        {action ? <div className="ifs-side">{saved}{action}</div> : saved}
      </header>

      {(f.total > 0 || proposalsError) && (
        <div className="ifs-fail" role="alert" data-testid="inflow-failures">
          <TriangleAlert size={16} aria-hidden />
          <div className="ifs-fail-body">
            {f.total > 0 && <strong>{f.total} bucket {f.total === 1 ? "action" : "actions"} failed today</strong>}
            {f.reasons.length > 0 && (
              <ul className="ifs-fail-list">
                {f.reasons.map(r => <li key={r.text}>{r.count} × {r.text}</li>)}
                {f.other > 0 && <li>{f.other} other</li>}
              </ul>
            )}
            {proposalsError && <span>{proposalsError}. Today&apos;s counts may be low.</span>}
          </div>
          {f.bucketId && onOpenBucket && <button type="button" className="ifs-fail-open" onClick={() => onOpenBucket(f.bucketId!)}>Open run log</button>}
        </div>
      )}

      <UnsubscribeStatus api={mutedApi} sample={state.sample} retries={retriesScheduled(proposals ?? [], t.startOfDay)} />

      <section aria-label="Pipeline">
        <div className="ifc-pipeline">
          {stages.map((s, i) => (
            <div key={s.key} className="ifc-stage-wrap">
              <div className={`ifc-stage ifc-stage-${s.key}`}>
                <div className="ifc-eyebrow">{s.label}</div>
                <div className="ifc-stage-n">{s.n}</div>
                <div className="ifc-muted ifc-stage-cap">{s.cap}</div>
              </div>
              {i < stages.length - 1 && <ArrowRight className="ifc-arrow" size={14} aria-hidden />}
            </div>
          ))}
        </div>
        <SegBar className="ifc-bar-main" parts={[{ cls: "handled", w: pct(t.handled, barTotal) }, { cls: "waiting", w: pct(t.waiting, barTotal) }, { cls: "check", w: pct(t.toCheck, barTotal) }]} />
      </section>
    </div>
  );
}

export function SegBar({ parts, className }: { parts: { cls: string; w: number }[]; className?: string }) {
  return <div className={`ifc-bar ${className ?? ""}`} aria-hidden>{parts.map(p => <span key={p.cls} className={`ifc-seg ifc-seg-${p.cls}`} style={{ width: `${p.w}%` }} />)}</div>;
}
