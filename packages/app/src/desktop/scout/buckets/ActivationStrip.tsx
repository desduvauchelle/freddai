import { useEffect, useMemo, useRef, useState } from "react";
import "./buckets.css";
import { AlertTriangle, Loader2, type LucideIcon } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import type { Bucket, Item, Source } from "../types";
import { scoutAutoApi, type AutoMode, type Proposal, type ScoutAutoApi } from "../auto-api";
import { bucketReadiness } from "./readiness";
import { MODE_ICON } from "./mode-icon";
import { MODE_HINT, MODE_NAME } from "./mode-model";
import { AUTOMATIC_SEND_NOTE, hasOutgoingStep } from "./editor-model";
import { automaticBlockers, automaticReason, CLASSIFIER_OFF_WARNING, type AutoResult, type ScoutAuto } from "./auto-model";

export interface ActivationStripProps {
  bucket: Bucket;
  sources: Source[];
  /** Host automation; undefined only with sample data. */
  auto?: ScoutAuto;
  sample?: boolean;
  /** Items, for the average confidence in the baby monitor readiness line. */
  items?: Item[];
  /** Proposal source for readiness; defaults to the host client. */
  proposalsApi?: Pick<ScoutAutoApi, "proposals">;
  now?: () => number;
  /** Locks every control (a pending suggestion cannot run yet). `disabledReason` is shown as the hint. */
  disabled?: boolean;
  disabledReason?: string;
  /** Opens Settings > Scout model; the "no rules and no Scout model" warning shows a button for it. Absent = text only. */
  onOpenScoutModel?(): void;
}

/** Mode, pause, enforcement and the buttons that change them. Success is shown only after the host answered. */
export function ActivationStrip({ bucket, sources, auto, sample, items, proposalsApi = scoutAutoApi, now = Date.now, disabled, disabledReason, onOpenScoutModel }: ActivationStripProps) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AutoResult | undefined>();
  const row = auto?.buckets[bucket.id];
  // Same rule as the bucket list and the Inflow groups: while auto state loads or failed show that, and a loaded state without this bucket is "Mode unknown", never Off.
  const missing = !sample && !!auto && auto.loaded && !auto.error && !row;
  const missingLogged = useRef(new Set<string>());
  useEffect(() => {
    if (missing && !missingLogged.current.has(bucket.id)) { missingLogged.current.add(bucket.id); console.error("scout.editor.mode_missing", { bucketId: bucket.id }); void auto?.refresh(); }
  }, [missing, bucket.id]);
  const loadingState = !sample && !!auto && !auto.loaded && !auto.error;
  const failedState = !sample && !!auto && !!auto.error;
  const mode: AutoMode = row?.mode ?? "draft";
  const paused = !!row?.paused;
  const unreadable = missing || loadingState || failedState;
  const unavailable = !!disabled || sample || !auto || !auto.canActivate || missing;
  const unassigned = bucket.sourceIds.length === 0;
  const UNASSIGNED_TIP = "No email account assigned. Pick one under Inboxes, then choose this mode.";
  const [decided, setDecided] = useState<{ proposals: Proposal[] } | { error: string } | undefined>();
  const watching = !sample && !!auto && mode === "training";
  useEffect(() => {
    if (!watching) { setDecided(undefined); return; }
    let alive = true;
    Promise.resolve().then(() => proposalsApi.proposals({ bucket_id: bucket.id }))
      .then(r => { if (alive) setDecided({ proposals: r.proposals }); })
      .catch((e: unknown) => { console.error("scout-readiness.load_failed", { bucketId: bucket.id, message: e instanceof Error ? e.message : String(e) }); if (alive) setDecided({ error: e instanceof Error ? e.message : String(e) }); });
    return () => { alive = false; };
  }, [watching, bucket.id, proposalsApi, auto?.buckets[bucket.id]?.pending_proposals]);
  const readiness = useMemo(() => (decided && "proposals" in decided ? bucketReadiness(decided.proposals, items ?? [], now()) : undefined), [decided, items, now]);
  const reasonAuto = automaticReason(row, automaticBlockers(bucket, sources));
  const shownWarnings = (row?.warnings ?? []).filter(w => w !== reasonAuto || mode === "automatic");
  const run = async (fn: () => Promise<AutoResult>) => {
    setBusy(true); setResult(undefined);
    try { setResult(await fn()); } finally { setBusy(false); }
  };
  const set = (m: AutoMode) => void runSafe(() => auto!.activate(bucket.id, m));
  // A thrown host error is shown too; `activate` and `pause` already turn their own failures into a message.
  const runSafe = async (fn: () => Promise<AutoResult>) => run(async () => {
    try { return await fn(); } catch (e) { console.error("scout.editor.mode_change_failed", { bucketId: bucket.id, message: e instanceof Error ? e.message : String(e) }); return { ok: false, message: e instanceof Error ? e.message : String(e) }; }
  });
  const off = unavailable || busy;
  const hint = disabled ? disabledReason : sample ? "Sample data · turning a bucket on needs your real Scout files."
    : !auto ? "Turning a bucket on needs the Scout app and its host."
    : auto.error ? `Automation is unavailable: ${auto.error}`
    : !auto.loaded ? "Checking the host…" : undefined;

  const autoOff = off || !!reasonAuto || unassigned;
  const autoTip = unassigned ? UNASSIGNED_TIP : reasonAuto ? `Automatic is unavailable: ${reasonAuto}` : undefined;
  const options: { value: AutoMode; label: string; Icon: LucideIcon; disabled: boolean; tip?: string }[] = [
    { value: "draft", label: MODE_NAME.draft, Icon: MODE_ICON.draft, disabled: off },
    { value: "training", label: MODE_NAME.training, Icon: MODE_ICON.training, disabled: off || unassigned, tip: unassigned ? UNASSIGNED_TIP : undefined },
    { value: "automatic", label: MODE_NAME.automatic, Icon: MODE_ICON.automatic, disabled: autoOff, tip: autoTip },
  ];
  const enabled = options.filter(o => !o.disabled);
  const onKey = (e: React.KeyboardEvent) => {
    const dir = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!dir || !enabled.length) return;
    e.preventDefault();
    const cur = (e.target as HTMLElement).getAttribute("data-mode-option");
    const i = enabled.findIndex(o => o.value === cur);
    const next = enabled[(i + dir + enabled.length) % enabled.length]!;
    // Arrows only move focus; Enter/Space selects, so arrowing past an option never fires a host action.
    (e.currentTarget as HTMLElement).querySelector<HTMLElement>(`[data-mode-option="${next.value}"]`)?.focus();
  };
  const selected = sample || unreadable ? undefined : mode;

  return (
    <section className="bka" aria-label="Automation" data-testid="activation-strip" data-mode={sample ? "sample" : mode}>
      <div className="bka-row">
        <div className="bka-seg" role="radiogroup" aria-label="Mode" aria-busy={busy || undefined} data-testid="mode-control" onKeyDown={onKey}>
          {options.map(o => {
            const checked = selected === o.value;
            return (
              <button key={o.value} type="button" role="radio" aria-checked={checked} data-mode-option={o.value} className={`bka-seg-opt${checked ? ` bka-seg-on bka-seg-${o.value}` : ""}`}
                tabIndex={checked || (!selected && o.value === "draft") ? 0 : -1} disabled={o.disabled} title={o.disabled ? o.tip : undefined}
                onClick={() => { if (!checked) set(o.value); }}>
                <o.Icon size={15} aria-hidden="true" />
                <span>{o.label}</span>
              </button>
            );
          })}
        </div>
        {busy && <span className="bk-muted bka-note" role="status">Applying…</span>}
        {loadingState && <span className="bk-muted bka-note" role="status" data-testid="mode-state" data-state="loading"><Loader2 size={12} className="animate-spin" aria-hidden="true" /> Checking mode…</span>}
        {failedState && <span className="bka-err bka-note" role="alert" data-testid="mode-state" data-state="error" title={`Automation is unavailable: ${auto!.error}`}>Mode unavailable</span>}
        {missing && <span className="bka-err bka-note" role="alert" data-testid="mode-state" data-state="unknown" title="Scout could not read this bucket's mode: the host has no entry for it.">Mode unknown</span>}
        {!sample && mode !== "draft" && paused && <span className="bka-chip bka-chip-warn">Paused</span>}
        {!sample && mode !== "draft" && row?.enforcement === "advisory" && <span className="bka-chip bka-chip-warn" title="The agent cannot be sandboxed, so its limits are instructions only."><AlertTriangle size={11} /> advisory</span>}
        <span className="bka-spacer" />
        {mode !== "draft" && <Button size="sm" variant="ghost" disabled={off} onClick={() => void runSafe(() => auto!.pause(bucket.id, !paused))}>{paused ? "Resume" : "Pause"}</Button>}
      </div>
      {!sample && !unreadable && <p className="bk-muted bka-explain" data-testid="mode-explain">{MODE_HINT[mode]} <span className="bka-live">Applies immediately, not part of Save.</span></p>}
      {hasOutgoingStep(bucket) && <p className="bka-reason bk-muted" data-testid="automatic-send-note">{AUTOMATIC_SEND_NOTE}</p>}
      {!sample && unassigned && <p className="bka-reason bk-muted" data-testid="unassigned-reason">{UNASSIGNED_TIP}</p>}
      {!sample && !unassigned && !!reasonAuto && mode !== "automatic" && <p className="bka-reason bk-muted" data-testid="automatic-reason">Automatic is unavailable: {reasonAuto}</p>}
      {watching && decided && (
        <p className="bka-ready" data-testid="readiness">
          {readiness ? <>
            <span>{readiness.text}</span>
            {readiness.ready && <span className="bka-ready-yes" data-testid="ready-for-automatic">Ready for automatic</span>}
          </> : <span className="bka-err" role="alert">Could not load your decisions: {"error" in decided ? decided.error : ""}</span>}
        </p>
      )}
      {!sample && !!shownWarnings.length && (
        <ul className="bka-warnings" aria-label="Warnings">{shownWarnings.map((w, i) => (
          <li key={`${i}-${w}`}>
            {w}
            {w === CLASSIFIER_OFF_WARNING && onOpenScoutModel && <> <Button type="button" size="sm" variant="outline" onClick={onOpenScoutModel}>Scout model</Button></>}
          </li>
        ))}</ul>
      )}
      {hint && <p className="bk-muted bka-hint" data-testid="auto-hint">{hint}</p>}
      {result && (result.ok
        ? <p className="bka-ok" role="status">{result.text}</p>
        : <p className="bka-err" role="alert">{result.message}</p>)}
    </section>
  );
}
