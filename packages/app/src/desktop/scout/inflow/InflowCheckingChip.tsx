import { Check, Loader2, TriangleAlert } from "lucide-react";
import { failedSources, newItemCount, type SyncUi } from "./sync";

const pad = (n: number) => String(n).padStart(2, "0");
/** HH:MM in the user's local time. */
export const clockText = (ms: number): string => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

export interface InflowSyncChipProps {
  sync: SyncUi;
  /** Display name for a source id (from scout-inbox.json sources); falls back to the id. */
  labelOf: (sourceId: string) => string;
  onRetry: () => void;
}

/** The one compact sync status next to the Inflow title: "Syncing…", "Synced HH:MM · N new", or a red failure with Retry. Mail content is never shown here. */
export function InflowSyncChip({ sync, labelOf, onRetry }: InflowSyncChipProps) {
  if (sync.phase === "syncing") {
    return (
      <span className="scout-inflow-chip" role="status" data-testid="inflow-checking" title="Syncing new mail from your connected inboxes.">
        <Loader2 size={12} className="animate-spin shrink-0" aria-hidden="true" />
        <span className="scout-inflow-chip-text">Syncing…</span>
      </span>
    );
  }
  const failures = sync.phase === "failed" ? undefined : failedSources(sync.result);
  // Host-level problems with no inbox of their own (e.g. "Checking emails that wait to be read: ...") are shown too, never dropped.
  const hostErrors = sync.phase === "failed" ? [] : sync.result.errors ?? [];
  if (sync.phase === "failed" || failures!.length || hostErrors.length) {
    const text = sync.phase === "failed" ? `Sync failed: ${sync.message}` : [...(failures!.length ? [`Sync failed for ${failures!.map(s => `${labelOf(s.sourceId)}: ${s.error}`).join("; ")}`] : []), ...hostErrors].join("; ");
    return (
      <span className="scout-inflow-chip scout-inflow-chip-error" role="alert" data-testid="inflow-sync-error" title={text}>
        <TriangleAlert size={12} className="shrink-0" aria-hidden="true" />
        <span className="scout-inflow-chip-text">{text}</span>
        <button type="button" className="scout-inflow-chip-link" onClick={onRetry}>Retry</button>
      </span>
    );
  }
  const n = newItemCount(sync.result);
  return (
    <span className="scout-inflow-chip" role="status" data-testid="inflow-checked" title={`Last sync finished ${new Date(sync.result.syncedAt).toLocaleString()}.`}>
      <Check size={12} className="shrink-0" aria-hidden="true" />
      <span className="scout-inflow-chip-text">Synced {clockText(sync.result.syncedAt)} · {n} new</span>
    </span>
  );
}
