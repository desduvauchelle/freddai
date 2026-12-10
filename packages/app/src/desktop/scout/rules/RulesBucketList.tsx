import { useEffect } from "react";
import { AlertTriangle, Loader2, Plus, Sparkles } from "lucide-react";
import { TooltipProvider } from "@freddai/ui/components/tooltip";
import { Button } from "@freddai/ui/components/button";
import { ScrollArea } from "@freddai/ui/components/scroll-area";
import type { Bucket, ScoutState } from "../types";
import { relTime } from "../overview/overview-model";
import type { ScoutAuto } from "../buckets/auto-model";
import { BucketBadge } from "../buckets/BucketBadge";
import { BucketModeIcon } from "../buckets/mode-icon";
import { groupBySource, liveBuckets, pendingSuggestions } from "./rules-model";
import { InboxChip, InboxEmpty, useInboxScope } from "../InboxFilter";
import { inboxMatchesBucket } from "../inbox-filter";

export interface RulesBucketListProps {
  state: ScoutState;
  selectedId?: string;
  /** Host automation; without it (sample data) status falls back to Draft. */
  auto?: ScoutAuto;
  onSelect(bucketId: string): void;
  onNew(): void;
  /** Suggestion controls; omitted when the host does not support them. */
  suggest?: { lastRunAt?: number; now: number; finding: boolean; onFind(): void };
}

/** What the list shows for a bucket: the host's mode; "Off" only without a host (sample data); unknown while loading, failed, or when the host has no row (logged). */
function ModeCell({ bucketId, auto }: { bucketId: string; auto?: ScoutAuto }) {
  const row = auto?.buckets[bucketId];
  const missing = !!auto && auto.loaded && !auto.error && !row;
  useEffect(() => { if (missing) console.error("scout.list.mode_missing", { bucketId }); }, [missing, bucketId]);
  const testId = `status-${bucketId}`;
  if (!auto) return <BucketModeIcon mode="draft" testId={testId} />;
  if (row) return <BucketModeIcon mode={row.mode} paused={row.paused} testId={testId} />;
  return <BucketModeIcon mode="unknown" testId={testId} detail={auto.error ? `Automation is unavailable: ${auto.error}` : !auto.loaded ? "Checking the host\u2026" : "The host has no mode for this bucket."} />;
}

function Row({ bucket, selected, onSelect, children }: { bucket: Bucket; selected: boolean; onSelect(): void; children: React.ReactNode }) {
  return (
    <button type="button" className="rl-row" data-testid={`rule-row-${bucket.id}`} aria-current={selected ? "true" : undefined} onClick={onSelect}>
      <BucketBadge bucket={bucket} size={26} />
      <span className="rl-row-text">
        <span className="rl-row-name">{bucket.name || "Untitled bucket"}</span>
        {bucket.sourceIds.length > 1 && <span className="rl-row-inboxes" data-testid={`inboxes-${bucket.id}`}>{bucket.sourceIds.length} inboxes</span>}
        {bucket.sourceIds.length === 1 && <span className="rl-row-chip"><InboxChip sourceId={bucket.sourceIds[0]} /></span>}
      </span>
      {children}
    </button>
  );
}

export function RulesBucketList({ state, selectedId, auto, onSelect, onNew, suggest }: RulesBucketListProps) {
  const { selected } = useInboxScope();
  /** Only buckets that cover the selected inbox (a several-inbox bucket shows when any of its inboxes is picked); buckets with no inbox show only under "All". */
  const covers = (b: Bucket) => inboxMatchesBucket(selected, b);
  const suggested = pendingSuggestions(state).filter(covers);
  const groups = groupBySource(state, liveBuckets(state).filter(covers));
  return (
    <TooltipProvider delayDuration={300}>
    <aside className="rl-list" aria-label="Buckets" data-testid="rules-list">
      <header className="rl-list-head">
        <h2 className="rl-h">Buckets</h2>
        <Button size="sm" variant="outline" onClick={onNew}><Plus size={14} />New bucket</Button>
      </header>
      {suggest && (
        <div className="rl-suggest" data-testid="suggest-controls">
          <Button size="sm" variant="outline" className="rl-suggest-btn" disabled={suggest.finding} onClick={suggest.onFind}>
            {suggest.finding ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
            {suggest.finding ? "Looking…" : "Find suggestions"}
          </Button>
          <div className="rl-suggest-meta">
            <span data-testid="suggest-last">{suggest.lastRunAt === undefined ? "Never checked" : `Last checked ${relTime(suggest.lastRunAt, suggest.now)}`}</span>
          </div>
        </div>
      )}
      <ScrollArea className="rl-list-scroll">
        {suggested.length > 0 && (
          <section className="rl-group" aria-label="Suggested" data-testid="group-suggested">
            <h3 className="rl-group-h">Suggested · {suggested.length}</h3>
            {suggested.map(b => (
              <Row key={b.id} bucket={b} selected={b.id === selectedId} onSelect={() => onSelect(b.id)}>{null}</Row>
            ))}
          </section>
        )}
        {groups.map(g => (
          <section key={g.key} className="rl-group" aria-label={g.label} data-testid={`group-${g.key}`}>
            <h3 className="rl-group-h">
              {g.unbound && <AlertTriangle size={12} className="rl-group-warn" aria-hidden data-testid="group-unbound-marker" />}
              {g.label}
            </h3>
            {g.unbound && <p className="rl-warn" data-testid="group-unbound-note">These buckets match no mail and cannot run until you pick an inbox.</p>}
            {g.buckets.map(b => (
              <Row key={b.id} bucket={b} selected={b.id === selectedId} onSelect={() => onSelect(b.id)}>
                <ModeCell bucketId={b.id} auto={auto} />
              </Row>
            ))}
          </section>
        ))}
        {!suggested.length && !groups.length && <div className="rl-empty"><InboxEmpty what="buckets">No buckets yet. Create one to start sorting your inflow.</InboxEmpty></div>}
      </ScrollArea>
    </aside>
    </TooltipProvider>
  );
}
