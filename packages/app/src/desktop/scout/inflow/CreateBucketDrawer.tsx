import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ExternalLink, Loader2, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import type { Bucket, ScoutState } from "../types";
import type { ScoutAuto } from "../buckets/auto-model";
import type { AgentAccountRef } from "../sources/sources-model";
import { RulesBucketEditor } from "../rules/RulesBucketEditor";
import { ExamplesColumn } from "../rules/ExamplesColumn";
import "../rules/rules.css";
import "./inflow.css";

export interface CreateBucketDrawerProps {
  state: ScoutState;
  bucketId: string;
  /** An existing bucket opened for editing (not one just created from emails): the header reads "Edit bucket". */
  existing?: boolean;
  auto?: ScoutAuto;
  accounts?: AgentAccountRef[];
  /** Every edit is saved like on the bucket page. Resolve to an error message (or undefined) once the file is written, so the drawer can show it. */
  onChange(next: Bucket): void | Promise<string | undefined>;
  onClose(): void;
  onOpenBucketPage(bucketId: string): void;
  onOpenItem?(itemId: string): void;
  onReload?(): void | Promise<void>;
}

type Ask = false | "close";

/** Right-side drawer with the same bucket editor the bucket page renders, for a bucket just made from picked emails.
 *  Edits already write through (`onChange`); text fields commit on blur, so Save blurs the focused field, waits for every write, then closes.
 *  × / Escape / a click on the dimmed page behind all run the same handler: they ask first when something is typed or in flight, else close. Closing keeps the bucket as a Draft.
 *  The drawer is anchored to the Scout pane (not the viewport), so it starts below the window titlebar: header buttons are never under the traffic lights or the drag region. */
export function CreateBucketDrawer({ state, bucketId, existing, auto, accounts, onChange, onClose, onOpenBucketPage, onOpenItem, onReload }: CreateBucketDrawerProps) {
  const bucket = state.buckets.buckets.find(b => b.id === bucketId);
  const drawerRef = useRef<HTMLElement>(null);
  const inflight = useRef(new Set<Promise<unknown>>());
  const [busy, setBusy] = useState(0);
  const [typing, setTyping] = useState(false);
  const [edited, setEdited] = useState(false);
  const [error, setError] = useState<string>();
  const [ask, setAsk] = useState<Ask>(false);
  const [saving, setSaving] = useState(false);
  const nameError = useRef<string | undefined>(undefined);
  const [nameInvalid, setNameInvalid] = useState(false);
  const stepErrors = useRef<string[]>([]);
  const [stepInvalid, setStepInvalid] = useState<string[]>([]);

  /** Runs one write, tracking it so Save can wait and a failure is shown, never dropped. */
  const write = useCallback((next: Bucket): Promise<string | undefined> => {
    setEdited(true); setTyping(false); setError(undefined);
    setBusy(n => n + 1);
    const p = Promise.resolve().then(() => onChange(next) as string | undefined | Promise<string | undefined>).catch((e: unknown) => (e instanceof Error ? e.message : String(e)))
      .then(err => { if (err) { console.error("scout-inflow.drawer_save_failed", { bucketId, message: err }); setError(err); } return err; })
      .finally(() => { inflight.current.delete(p); setBusy(n => n - 1); });
    inflight.current.add(p);
    return p;
  }, [onChange, bucketId]);

  const unsaved = typing || busy > 0 || !!error || nameInvalid || stepInvalid.length > 0;
  /** Commits a focused text field (they save on blur), waits for all writes. Resolves to an error or undefined. */
  const flush = useCallback(async (): Promise<string | undefined> => {
    const el = document.activeElement;
    if (el instanceof HTMLElement && drawerRef.current?.contains(el)) el.blur();
    let err: string | undefined;
    while (inflight.current.size) { const r = await Promise.all([...inflight.current]); err = (r as (string | undefined)[]).find(Boolean) ?? err; }
    return err;
  }, []);
  const save = useCallback(async () => {
    setSaving(true);
    const err = await flush();
    setSaving(false);
    if (err) { setError(err); setAsk(false); return; }
    if (nameError.current) { setError(nameError.current); setAsk(false); return; }
    if (stepErrors.current.length) { setError(stepErrors.current[0]!); setAsk(false); return; }
    setTyping(false);
    onClose();
  }, [flush, onClose]);
  const requestClose = useCallback(() => { if (unsaved) setAsk("close"); else onClose(); }, [unsaved, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) { if (ask) setAsk(false); else requestClose(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose, ask]);
  if (!bucket) return null;
  const examples = (bucket.examples?.positive ?? []).map(id => state.items.items.find(i => i.id === id)).filter((i): i is NonNullable<typeof i> => !!i);
  const status = error ? undefined : busy > 0 || saving ? "Saving…" : typing ? "Unsaved changes" : edited ? "Saved" : undefined;
  return (
    <>
      <div className="ifc-drawer-scrim" aria-hidden="true" data-testid="drawer-scrim" onClick={requestClose} />
      <aside ref={drawerRef} className="ifc-drawer" role="dialog" aria-label={existing ? "Edit bucket" : "Create bucket"} data-testid="create-bucket-drawer">
        <header className="ifc-drawer-head">
          <h2>{existing ? `Edit bucket: ${bucket.name}` : `New bucket from ${examples.length + (bucket.examples?.archived?.length ?? 0)} email${examples.length + (bucket.examples?.archived?.length ?? 0) === 1 ? "" : "s"}`}</h2>
          <span className={`ifc-save-status${error ? " ifc-save-err" : ""}`} role={error ? "alert" : "status"} data-testid="save-status">
            {error ? `Could not save: ${error}` : status}
          </span>
          <TooltipProvider delayDuration={300}>
            <IconTip label="Open bucket page"><Button size="icon-sm" variant="ghost" className="ifc-open-page" aria-label="Open bucket page" onClick={() => onOpenBucketPage(bucket.id)}><ExternalLink size={15} aria-hidden /></Button></IconTip>
            <IconTip label="Save"><Button size="icon-sm" className="ifc-save-btn" aria-label="Save" disabled={saving || stepInvalid.length > 0} title={stepInvalid[0]} data-state={saving ? "saving" : unsaved ? "dirty" : "clean"} onClick={() => void save()}>{saving ? <Loader2 size={15} className="ifc-spin" aria-hidden /> : <Check size={15} aria-hidden />}</Button></IconTip>
            <IconTip label="Close"><Button size="icon-sm" variant="ghost" aria-label="Close" onClick={requestClose}><X size={15} aria-hidden /></Button></IconTip>
          </TooltipProvider>
        </header>
        {ask && (
          <div className="ifc-confirm" role="alertdialog" aria-label="Save changes?" data-testid="close-confirm">
            <strong>Save changes?</strong>
            <span className="ifc-confirm-note">The bucket stays as a Draft either way. Discard only drops what you typed and did not save.</span>
            <div className="ifc-confirm-actions">
              <Button size="sm" onClick={() => void save()}>Save</Button>
              <Button size="sm" variant="outline" onClick={() => { setAsk(false); onClose(); }}>Discard</Button>
              <Button size="sm" variant="ghost" onClick={() => setAsk(false)}>Keep editing</Button>
            </div>
          </div>
        )}
        <div className="ifc-drawer-body" onInput={() => setTyping(true)} onBlur={() => setTyping(false)}>
          <RulesBucketEditor key={bucket.id} accounts={accounts} labelledFields onNameError={m => { nameError.current = m; setNameInvalid(!!m); }} onStepErrors={m => { stepErrors.current = m; setStepInvalid(m); }} state={state} bucket={bucket} auto={auto} onChange={b => void write(b)} onApprove={() => {}} onDismiss={() => {}} onRunFinished={onReload} />
          <section className="ifc-drawer-ex" aria-label="Examples">
            <ExamplesColumn bucket={bucket} items={examples} allItems={state.items.items} onChange={b => void write(b)} onOpenItem={onOpenItem} />
          </section>
        </div>
      </aside>
    </>
  );
}

function IconTip({ label, children }: { label: string; children: React.ReactElement }) {
  return <Tooltip><TooltipTrigger asChild>{children}</TooltipTrigger><TooltipContent side="bottom">{label}</TooltipContent></Tooltip>;
}
