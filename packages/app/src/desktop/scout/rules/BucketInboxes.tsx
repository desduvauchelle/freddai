import type { Bucket, Source, Workspace } from "../types";
import { setInbox } from "../buckets/bucket-model";
import { sourceOrigin, type AgentAccountRef } from "../sources/sources-model";
import { sourceDisplayName } from "../source-display";

/**
 * The inbox of a bucket. A bucket belongs to exactly ONE inbox, so this is a single read-only line ("Inbox: Gmail · me@x.com") once the bucket has one.
 * Only a bucket with no inbox yet (new, draft or suggested) shows a single-choice picker; once it has an inbox that inbox is fixed (to reuse the same rules on
 * another inbox, create a bucket there). Off or removed sources cannot be picked.
 */
export function BucketInboxes({ bucket, sources, workspaces = [], accounts = [], onChange, onOpenSources }: { bucket: Bucket; sources: Source[]; workspaces?: Workspace[]; accounts?: AgentAccountRef[]; onChange(next: Bucket): void; /** Opens Scout's Sources page (offered next to the "no active sources" warning). */ onOpenSources?(): void }) {
  const id = bucket.sourceIds[0];
  const source = id ? sources.find(s => s.id === id) : undefined;
  const choices = sources.filter(s => !s.paused && !s.removed);
  const workspace = source?.workspaceId ? workspaces.find(w => w.id === source.workspaceId) : undefined;
  return (
    <section className="rl-card" aria-label="Inbox" data-testid="bucket-inboxes">
      <h3 className="rl-section-h">Inbox</h3>
      {id ? (
        <>
          <p data-testid="bucket-inbox-line" className="rl-inbox-line">
            <span className="rl-muted">Inbox: </span>
            <strong>{source ? sourceDisplayName(source) : `Unknown source (${id})`}{source?.removed ? " (removed)" : source?.paused ? " (off)" : ""}</strong>
          </p>
          {(!source || source.paused || source.removed) && (
            <p className="rl-warn" role="alert" data-testid="no-active-sources">
              This inbox is {source?.removed ? "removed" : source?.paused ? "off" : "not connected"}, so this bucket cannot run. Turn it on in Sources, in Scout's "…" menu.
              {onOpenSources && <>{" "}<button type="button" className="rl-link" data-testid="open-sources-from-inboxes" onClick={onOpenSources}>Open Sources</button></>}
            </p>
          )}
          {source && <p className="rl-muted rl-origin" data-testid="bucket-inbox-origin">via {sourceOrigin(source, accounts).label}{workspace ? ` · workspace ${workspace.name}` : ""}</p>}
          <p className="rl-muted" data-testid="inboxes-summary">A bucket belongs to one inbox. For the same rules on another inbox, create a bucket there.</p>
        </>
      ) : (
        <>
          <p className="rl-muted" data-testid="inboxes-summary">Pick the one inbox this bucket applies to. It cannot be changed afterwards.</p>
          <p className="rl-warn" role="alert" data-testid="no-account-warning">No email account assigned. This bucket cannot run until you pick one.</p>
          <div role="radiogroup" aria-label="Inbox for this bucket" className="rl-sources">
            {choices.map(s => (
              <label key={s.id} className="rl-source-label rl-source" data-testid={`source-${s.id}`}>
                <input type="radio" name={`inbox-${bucket.id}`} aria-label={sourceDisplayName(s)} checked={false} onChange={() => onChange(setInbox(bucket, s.id))} />
                <span className="rl-source-text">
                  <span className="rl-source-name">{sourceDisplayName(s)}</span>
                  <span className="rl-muted rl-origin">via {sourceOrigin(s, accounts).label}</span>
                </span>
              </label>
            ))}
          </div>
          {choices.length === 0 && (
            <p className="rl-muted" data-testid="no-active-sources">
              No active sources. Turn one on in Sources, in Scout's "…" menu.
              {onOpenSources && <>{" "}<button type="button" className="rl-link" data-testid="open-sources-from-inboxes" onClick={onOpenSources}>Open Sources</button></>}
            </p>
          )}
        </>
      )}
    </section>
  );
}
