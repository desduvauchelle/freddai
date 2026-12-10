import { useCallback, useEffect, useId, useRef, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import type { ImportResult, ImportStatus, ScoutImportApi } from "./import-api";
import { copiedLine, importErrorMessage, pausedLine, reconnectGroups, unresolvedNeedsBuckets, unresolvedSummary, type ImportTarget } from "./import-model";

/** Another Scout instance (the pane and Settings can both be mounted) finished an import: refresh status and reload. */
const IMPORTED_EVENT = "freddai:scout-imported";
const alertClass = "rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive dark:text-red-300";
const cardClass = "mx-3.5 my-3 max-w-2xl space-y-3 rounded-lg border bg-card p-4 text-sm text-card-foreground";

const errText = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * "Import from the Scout app": a one-time copy of the standalone Scout app's buckets, inbox, notes and skills into Freddai.
 * `pane` shows it only on an empty Scout; `settings` (Settings > Scout > Sources) always says where the import stands.
 * The result summary stays until dismissed, so the card owns it and keeps rendering after the import makes Scout non-empty.
 * `onImported` reloads Scout's state; a failed reload is shown, never swallowed. Nothing here falls back to sample data.
 */
export function ImportFromScout({ api, mode, empty, onImported, onOpen }: { api: ScoutImportApi; mode: "pane" | "settings"; empty: boolean; onImported: () => Promise<void> | void; /** Takes the user to the page a summary line names. Absent: the lines stay text. */ onOpen?: (target: ImportTarget) => void }) {
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reloadError, setReloadError] = useState("");
  const [result, setResult] = useState<ImportResult | null>(null);
  const alive = useRef(true);
  const me = useId();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const loadStatus = useCallback(() => {
    api.status().then(s => { if (alive.current) { setStatus(s); setStatusError(""); } }, e => {
      console.error("scout.import.status_failed", { message: errText(e) });
      if (alive.current) setStatusError(`Could not check for Scout app data: ${errText(e)}`);
    });
  }, [api]);
  useEffect(() => { loadStatus(); }, [loadStatus]);
  useEffect(() => {
    const onEvent = (ev: Event) => {
      if ((ev as CustomEvent<{ origin?: string }>).detail?.origin === me) return;
      loadStatus();
      Promise.resolve(onImported()).catch(e => { if (alive.current) setReloadError(errText(e)); });
    };
    window.addEventListener(IMPORTED_EVENT, onEvent);
    return () => window.removeEventListener(IMPORTED_EVENT, onEvent);
  }, [me, loadStatus, onImported]);

  const run = async () => {
    setBusy(true); setError(""); setReloadError("");
    try {
      const r = await api.run();
      if (!alive.current) return;
      setResult(r);
      setStatus(s => (s ? { ...s, already_imported: true } : s));
      window.dispatchEvent(new CustomEvent(IMPORTED_EVENT, { detail: { origin: me } }));
      try { await onImported(); } catch (e) {
        console.error("scout.import.reload_failed", { message: errText(e) });
        if (alive.current) setReloadError(errText(e));
      }
    } catch (e) {
      console.error("scout.import.failed", { message: errText(e) });
      if (alive.current) setError(importErrorMessage(e));
    } finally { if (alive.current) setBusy(false); }
  };

  if (result) return <ImportSummary result={result} reloadError={reloadError} onOpen={onOpen} onDismiss={() => setResult(null)} />;
  if (statusError) return <div className="mx-3.5 my-3 max-w-2xl"><p role="alert" data-testid="scout-import-status-error" className={alertClass}>{statusError}</p></div>;
  if (!status) return null;
  if (status.already_imported) {
    return mode === "settings" ? <p data-testid="scout-import-done" className="mb-4 max-w-2xl text-xs text-muted-foreground">Scout data from the Scout app is already imported here. The import never overwrites it.</p> : null;
  }
  if (!status.scout_app_found) {
    return mode === "settings" ? <p data-testid="scout-import-absent" className="mb-4 max-w-2xl text-xs text-muted-foreground">The Scout app's data was not found on this Mac, so there is nothing to import.</p> : null;
  }
  if (mode === "pane" && !empty) return null;
  const total = status.files.reduce((n, f) => n + f.bytes, 0);
  return (
    <section className={cardClass} aria-labelledby="scout-import-heading" data-testid="scout-import-card">
      <div className="space-y-2">
        <h3 id="scout-import-heading" className="text-sm font-medium">Import from the Scout app</h3>
        <p className="text-muted-foreground">This copies your buckets, inbox, notes and skills from the Scout app into Freddai. The Scout app's data is not changed. Your buckets arrive paused, so nothing runs until you turn each one back on.</p>
        {status.files.length > 0 && <p className="text-xs text-muted-foreground" data-testid="scout-import-files">{status.files.length} {status.files.length === 1 ? "item" : "items"} found ({size(total)}).</p>}
        {status.blocked_reason && <p role="status" className="text-xs text-muted-foreground" data-testid="scout-import-blocked">{status.blocked_reason}</p>}
      </div>
      {error && <p role="alert" data-testid="scout-import-error" className={alertClass}>{error}</p>}
      <div>
        <Button type="button" disabled={busy} aria-busy={busy} onClick={() => void run()}>
          {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}{busy ? "Importing…" : "Import from Scout"}
        </Button>
      </div>
    </section>
  );
}

function ImportSummary({ result, reloadError, onDismiss, onOpen }: { result: ImportResult; reloadError: string; onDismiss: () => void; onOpen?: (target: ImportTarget) => void }) {
  const groups = reconnectGroups(result.needs_reconnect);
  const unresolved = unresolvedSummary(result.unresolved);
  return (
    <section className={cardClass} aria-labelledby="scout-import-result-heading" data-testid="scout-import-result">
      <div className="flex items-center gap-2">
        <CheckCircle2 size={16} className="shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
        <h3 id="scout-import-result-heading" className="text-sm font-medium">Imported from the Scout app</h3>
      </div>
      <p>{copiedLine(result)}</p>
      {result.paused_activations > 0 && <p data-testid="scout-import-paused">{pausedLine(result.paused_activations)}</p>}
      {reloadError && <p role="alert" data-testid="scout-import-reload-error" className={alertClass}>The import finished, but Scout could not reload its data: {reloadError}. Reopen Scout to see it.</p>}
      {groups.length > 0 && (
        <div className="space-y-2" data-testid="scout-import-reconnect">
          <p className="font-medium">To reconnect</p>
          {groups.map(g => (
            <div key={g.title} className="space-y-1">
              <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{g.title}: fix in {g.where}{g.target && onOpen && <Button type="button" size="sm" variant="outline" onClick={() => onOpen(g.target!)}>Open {g.where.split(" > ").slice(-1)[0]!.replace(/ \(.*\)$/, "")}</Button>}</p>
              <ul className="list-disc space-y-1.5 pl-5">{g.entries.map((n, i) => <li key={`${n.kind}-${n.label}-${i}`}><span className="block break-words font-medium">{n.label}</span><span className="block break-words text-muted-foreground">{n.why}</span></li>)}</ul>
            </div>
          ))}
        </div>
      )}
      {unresolved.length > 0 && (
        <div className="space-y-1" data-testid="scout-import-unresolved">
          <p className="font-medium">Needs a choice</p>
          <ul className="list-disc space-y-0.5 pl-5">{unresolved.map(l => <li key={l}>{l}</li>)}</ul>
          {onOpen && unresolvedNeedsBuckets(result.unresolved) && <div><Button type="button" size="sm" variant="outline" onClick={() => onOpen("rules")}>Open buckets</Button></div>}
        </div>
      )}
      <div><Button type="button" variant="outline" onClick={onDismiss}>Dismiss</Button></div>
    </section>
  );
}
