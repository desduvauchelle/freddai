import { useMemo, useState } from "react";
import { ArrowRight, Check } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Switch } from "@freddai/ui/components/switch";
import type { InflowCheck, Item, ItemPanelContext, ScoutState } from "../types";
import { describeDecision, fmtTime, skipSuggestion, workspaceShort } from "./inflow-model";
import "./inflow.css";

export interface AllClearProps {
  state: ScoutState;
  check: InflowCheck;
  now: number;
  onGoOverview(): void;
  onReviewBuckets(): void;
  onUndoRule(ruleId: string): void;
  onCreateSuggestedBucket(name: string): void;
  onDismissSuggestion(): void;
  onOpenItem(ctx: ItemPanelContext): void;
}

export function AllClear({ state, check, onGoOverview, onReviewBuckets, onUndoRule, onCreateSuggestedBucket, onDismissSuggestion, onOpenItem }: AllClearProps) {
  const [dismissed, setDismissed] = useState(false);
  const checked = check.decisions.length;
  const minutes = Math.max(1, Math.round(((check.finishedAt ?? check.startedAt) - check.startedAt) / 60000));
  const byBuckets = Math.max(0, check.counts.in - checked);
  const left = Math.max(0, check.counts.toCheck - checked);

  const byWorkspace = useMemo(() => {
    const out: { id: string; name: string; color: string; lines: { item: Item; text: string }[] }[] = [];
    for (const d of check.decisions) {
      const item = state.items.items.find(i => i.id === d.itemId);
      if (!item) continue;
      let ws = out.find(w => w.id === item.workspaceId);
      if (!ws) {
        const w = state.items.workspaces.find(x => x.id === item.workspaceId);
        ws = { id: item.workspaceId, name: w?.name ?? item.workspaceId, color: w?.color ?? "var(--muted-foreground)", lines: [] };
        out.push(ws);
      }
      ws.lines.push({ item, text: describeDecision(item, d.action) });
    }
    return out;
  }, [state, check]);

  const rules = state.buckets.rulesLearned.filter(r => check.rulesLearned.includes(r.id) && !r.undone);
  const review = state.items.items.filter(i => i.followThrough && i.status === "needs_review");
  const suggestion = dismissed ? null : skipSuggestion(state, check);

  return (
    <div className="ifc ifc-clear" data-testid="all-clear">
      <div className="ifc-clear-hero">
        <span className="ifc-check-circle"><Check size={28} aria-hidden /></span>
        <h1 className="ifc-clear-title">All clear.</h1>
        <p className="ifc-lede">You checked {checked} of my calls in {minutes} {minutes === 1 ? "minute" : "minutes"}. Your buckets handled the other {byBuckets}.</p>
        <div className="ifc-pill" aria-label="Summary">
          <span>{check.counts.in} in</span><span>→</span><span>{byBuckets} by buckets</span><span>→</span><span>{checked} checked by you</span><span>→</span><span>{left} left</span>
        </div>
      </div>

      <div className="ifc-cols">
        <section className="ifc-col" aria-label="What you checked">
          <h2 className="ifc-col-title">What you checked <span className="ifc-count">{checked}</span></h2>
          {byWorkspace.map(w => (
            <div key={w.id} className="ifc-card ifc-checked-ws">
              <div className="ifc-eyebrow"><span className="ifc-dot" style={{ background: w.color, marginRight: 6 }} />{w.name}</div>
              {w.lines.map(l => (
                <button key={l.item.id} type="button" className="ifc-checked-line" onClick={() => onOpenItem({ itemId: l.item.id })}>
                  <Check size={14} className="ifc-green" aria-hidden /><span>{l.text}</span>
                </button>
              ))}
            </div>
          ))}
        </section>

        <section className="ifc-col" aria-label="New rules learned">
          <h2 className="ifc-col-title">New rules learned <span className="ifc-count">{rules.length}</span></h2>
          {rules.map(r => {
            const bucket = state.buckets.buckets.find(b => b.id === r.bucketId);
            const from = r.learnedFrom ?? state.items.items.find(i => i.id === r.fromItemId)?.title;
            return (
              <div key={r.id} className="ifc-card ifc-rule" data-testid={`rule-${r.id}`}>
                <div className="ifc-rule-top">
                  <span className="ifc-chip">{bucket?.name ?? r.bucketId}</span><span className="ifc-new">New</span><span className="ifc-spacer" />
                  <Switch checked aria-label={`Rule on: ${r.whenText}`} onCheckedChange={on => { if (!on) onUndoRule(r.id); }} />
                </div>
                <div className="ifc-rule-line"><b>WHEN</b>{r.whenText}</div>
                <div className="ifc-rule-line"><b>THEN</b>{r.thenText}</div>
                <div className="ifc-rule-foot"><span className="ifc-muted">{from ? `Learned from ${from}` : "Learned from your checks"}</span>
                  <button type="button" className="ifc-link" onClick={() => onUndoRule(r.id)}>Undo</button></div>
              </div>
            );
          })}
          {suggestion && (
            <div className="ifc-suggest">
              <div>You skipped {suggestion.count} {suggestion.workspace.name} emails this week. Make them a bucket?</div>
              <div className="ifc-suggest-btns">
                <Button size="sm" onClick={() => onCreateSuggestedBucket(suggestion.workspace.name)}>Create {workspaceShort(suggestion.workspace.name)} bucket</Button>
                <Button size="sm" variant="ghost" onClick={() => { setDismissed(true); onDismissSuggestion(); }}>Not now</Button>
              </div>
            </div>
          )}
        </section>

        <section className="ifc-col" aria-label="Needs review">
          <h2 className="ifc-col-title">Needs review <span className="ifc-count">{review.length}</span></h2>
          {review.map(i => (
            <button key={i.id} type="button" className="ifc-card ifc-review" onClick={() => onOpenItem({ itemId: i.id })}>
              <span className="ifc-review-circle" aria-hidden />
              <span className="ifc-review-text"><strong>{i.title}</strong><span className="ifc-muted">{i.run?.after ?? (i.waiting ? `${i.waiting.on}: ${i.waiting.what}` : "")}</span></span>
              <ArrowRight size={16} aria-hidden />
            </button>
          ))}
          <div className="ifc-next">
            <strong>Next inflow check{check.nextCheckAt ? ` at ${fmtTime(check.nextCheckAt)}` : ""}</strong>
            <div className="ifc-footer-sub">Buckets keep clearing in the background. Anything urgent reaches you right away.</div>
          </div>
        </section>
      </div>

      <div className="ifc-clear-btns">
        <Button onClick={onGoOverview}>Go to overview</Button>
        <Button variant="outline" onClick={onReviewBuckets}>Review buckets</Button>
      </div>
    </div>
  );
}
