import { Checkbox } from "@freddai/ui/components/checkbox";
import type { Bucket, Source } from "../types";
import { addSource, removeSource } from "../buckets/bucket-model";
import { sourceOrigin, type AgentAccountRef } from "../sources/sources-model";
import { sourceDisplayName } from "../source-display";

/**
 * Inboxes of a bucket: a multi-select over the connected sources. The bucket is applied to mail from every ticked inbox;
 * each run acts on the mail's own account. Sources that are Off or removed cannot be newly ticked; a ticked one can always be unticked.
 */
export function BucketInboxes({ bucket, sources, accounts = [], onChange, onOpenSources }: { bucket: Bucket; sources: Source[]; accounts?: AgentAccountRef[]; onChange(next: Bucket): void; /** Opens Scout's Sources page (offered next to the "no active sources" warning). */ onOpenSources?(): void }) {
  const known = new Set(sources.map(s => s.id));
  const choices = sources.filter(s => bucket.sourceIds.includes(s.id) || (!s.paused && !s.removed));
  const unknown = bucket.sourceIds.filter(id => !known.has(id));
  const n = bucket.sourceIds.length;
  const hasActive = sources.some(s => !s.paused && !s.removed);
  return (
    <section className="rl-card" aria-label="Inboxes" data-testid="bucket-inboxes">
      <h3 className="rl-section-h">Inboxes</h3>
      <p className="rl-muted" data-testid="inboxes-summary">{n === 0 ? "Pick the inboxes this bucket applies to." : n === 1 ? "Applies to mail from this inbox." : `Applies to mail from these ${n} inboxes. Each run acts on the mail's own inbox.`}</p>
      {n === 0 && <p className="rl-warn" role="alert" data-testid="no-account-warning">No email account assigned. This bucket cannot run until you pick one.</p>}
      <ul className="rl-sources" role="group" aria-label="Inboxes this bucket applies to">
        {choices.map(s => {
          const on = bucket.sourceIds.includes(s.id);
          const name = sourceDisplayName(s);
          return (
            <li key={s.id} className="rl-source" data-testid={`source-${s.id}`}>
              <label className="rl-source-label">
                <Checkbox aria-label={name} checked={on} onCheckedChange={v => onChange(v === true ? addSource(bucket, s.id) : removeSource(bucket, s.id))} />
                <span className="rl-source-text">
                  <span className="rl-source-name">{name}{s.removed ? " (removed)" : s.paused ? " (off)" : ""}</span>
                  <span className="rl-muted rl-origin">via {sourceOrigin(s, accounts).label}</span>
                </span>
              </label>
            </li>
          );
        })}
        {unknown.map(id => (
          <li key={id} className="rl-source" data-testid={`source-${id}`}>
            <label className="rl-source-label">
              <Checkbox aria-label={`Unknown source (${id})`} checked onCheckedChange={() => onChange(removeSource(bucket, id))} />
              <span className="rl-source-text"><span className="rl-source-name">Unknown source ({id})</span></span>
            </label>
          </li>
        ))}
      </ul>
      {!hasActive && (
        <p className="rl-muted" data-testid="no-active-sources">
          No active sources. Turn one on in Sources, in Scout's "…" menu.
          {onOpenSources && <>{" "}<button type="button" className="rl-link" data-testid="open-sources-from-inboxes" onClick={onOpenSources}>Open Sources</button></>}
        </p>
      )}
    </section>
  );
}
