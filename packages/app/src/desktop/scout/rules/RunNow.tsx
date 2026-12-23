import { useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import type { Bucket, Item, Source } from "../types";
import { scoutAutoApi, type Proposal, type ScoutAutoApi } from "../auto-api";
import { waitingForRead } from "./run-log-model";
import { explainRunScope, mailAccountOf, msg, NO_MAIL_ACTION, senderOf, stepKind, VERB, isTrainingBucket, type NoteLine, type Row, runBucketOnItems } from "./run-bucket";

type NoteProgress = { step: number; of: number; title: string; emails: number };
type Phase = { name: "idle" } | { name: "confirm" } | { name: "starting" } | ({ name: "note" } & NoteProgress) | { name: "running"; done: number; total: number; current?: { itemId: string; sender: string; subject: string } } | { name: "done" } | { name: "undoing"; done: number; total: number } | { name: "undone" };

export interface RunNowProps {
  bucket: Bucket;
  items: Item[];
  sources: Source[];
  /** Host automation; undefined with sample data. */
  auto?: unknown;
  /** Why the block is locked (a pending suggestion). */
  disabledReason?: string;
  api?: ScoutAutoApi;
  /** Called after a run or undo so Scout reloads the items (and the pending proposals) from disk. */
  onFinished(): void | Promise<void>;
  /** Goes to the to-check list where pending proposals are approved. Without it the "Review" link is not shown. */
  onReviewProposals?(): void;
}

/** "Run now": runs the bucket's steps on its positive examples that are still in the inbox, whatever the bucket mode. */
export function RunNow({ bucket, items, sources, auto, disabledReason, api = scoutAutoApi, onFinished, onReviewProposals }: RunNowProps) {
  const [phase, setPhase] = useState<Phase>({ name: "idle" });
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [noteLines, setNoteLines] = useState<NoteLine[]>([]);
  const liveScope = useMemo(() => explainRunScope(bucket, items), [bucket, items]);
  // The scope is frozen when a run starts: the reload after the run flips the emails to "handled", which must not re-list them as "Not run".
  const [frozen, setFrozen] = useState<ReturnType<typeof explainRunScope> | undefined>();
  const runningRef = useRef(false);
  const scope = frozen ?? liveScope;
  const { targets, skipped, stepsNote } = scope;
  const steps = bucket.steps.filter(s => s.enabled !== false);
  const kindOf = (p: Proposal | undefined, stepId: string) => stepKind(bucket, p, stepId);
  const accounts = [...new Set(targets.map(t => mailAccountOf(t, sources)).filter((a): a is string => !!a))];
  const n = targets.length;
  const training = isTrainingBucket(auto, bucket.id);
  const reason = disabledReason ?? (!auto ? "Running needs the Scout app and its host." : undefined);
  const irreversible = steps.some(s => /unsubscribe|send|forward/.test(s.kind));
  const noteSteps = steps.filter(s => s.kind === "update_note");
  const hasMailSteps = steps.some(s => !NO_MAIL_ACTION.has(s.kind));
  const busy = phase.name === "starting" || phase.name === "note" || phase.name === "running" || phase.name === "undoing";

  const run = async () => {
    if (runningRef.current) { console.error("scout-run-now.double_start_ignored", { bucketId: bucket.id }); return; }
    runningRef.current = true;
    try { await runOnce(); } finally { runningRef.current = false; }
  };
  const runOnce = async () => {
    setError(undefined); setRows([]); setNoteLines([]); setFrozen(liveScope); setPhase({ name: "starting" });
    const r = await runBucketOnItems({
      api, bucket, targets: liveScope.targets, accounts,
      onProgress: p => setPhase(p),
      onNoteLines: setNoteLines,
      onRows: setRows,
    });
    if (!r.started) { setFrozen(undefined); setError(r.error); setPhase({ name: "confirm" }); return; }
    setRows(r.rows); setNoteLines(r.noteLines);
    if (r.error) setError(r.error);
    setPhase({ name: "done" });
    try { await onFinished(); } catch (e) { console.error("scout-run-now.reload_failed", { message: msg(e) }); setError(`Could not reload Scout: ${msg(e)}`); }
  };

  const undoable = rows.filter(r => r.proposal?.undoable);
  const awaitingCount = rows.filter(r => r.awaiting).length;
  const undoAll = async () => {
    setError(undefined);
    const errs: string[] = [];
    setPhase({ name: "undoing", done: 0, total: undoable.length });
    for (const [idx, r] of undoable.entries()) {
      try { await api.undo(r.proposal!.id); }
      catch (e) { console.error("scout-run-now.undo_failed", { proposal: r.proposal!.id, message: msg(e) }); errs.push(`${r.sender}: ${msg(e)}`); }
      setPhase({ name: "undoing", done: idx + 1, total: undoable.length });
    }
    if (errs.length) setError(`Could not undo ${errs.length}: ${errs.join("; ")}`);
    setPhase({ name: "undone" });
    try { await onFinished(); } catch (e) { console.error("scout-run-now.reload_failed", { message: msg(e) }); }
  };

  const count = (pred: (l: string) => boolean) => rows.filter(r => r.lines.some(pred)).length;
  const summary = (() => {
    const parts: string[] = [];
    for (const [k, verb] of Object.entries(VERB)) {
      const c = rows.filter(r => r.proposal?.results.some(s => s.state === "executed" && kindOf(r.proposal, s.step_id) === k)).length;
      if (c) parts.push(`${c} ${verb}`);
    }
    const noUnsub = count(l => l.startsWith("⚠ unsubscribe not possible"));
    if (noUnsub) parts.push(`${noUnsub} unsubscribe not possible`);
    const waiting = rows.filter(r => r.awaiting).length;
    if (waiting) parts.push(`${waiting} waiting for your approval`);
    const waitingRead = rows.filter(r => r.proposal && waitingForRead(r.proposal)).length;
    if (waitingRead) parts.push(`${waitingRead} waiting until read`);
    const needs = count(l => l.startsWith("Needs you"));
    if (needs) parts.push(`${needs} need you`);
    const failed = rows.filter(r => r.kind === "error").length;
    if (failed) parts.push(`${failed} failed`);
    const notes = noteLines.filter(l => l.tone === "ok" && !l.awaiting && l.text.startsWith("Note ")).length;
    if (notes) parts.unshift(`${notes} note${notes === 1 ? "" : "s"} updated`);
    const awaitingNotes = noteLines.filter(l => l.awaiting).length;
    if (awaitingNotes) parts.unshift(`${awaitingNotes} note update${awaitingNotes === 1 ? "" : "s"} waiting for your approval`);
    const noteBad = noteLines.filter(l => l.tone === "error").length;
    if (noteBad) parts.push(`${noteBad} note${noteBad === 1 ? "" : "s"} failed`);
    if (parts.length) return parts.join(" · ");
    const unchanged = noteLines.filter(l => l.tone === "ok" && !l.awaiting).length;
    if (unchanged) return "Ran, no changes needed";
    if (rows.length) return `Ran on ${rows.length} email${rows.length === 1 ? "" : "s"}: ${rows.map(r => r.lines.join(", ").replace(/^[✓✗⚠] /, "")).join("; ") || "no step had an effect"}`;
    return stepsNote ? "Nothing ran: see why below." : (n === 0 ? "Nothing to run on: every example is skipped (see below)." : "Nothing ran, and the host reported no reason. Check the Scout log.");
  })();
  // Examples that left the inbox were dealt with by hand: a normal state, so one neutral line instead of one row each.
  const goneCount = skipped.filter(s => s.code === "gone").length;
  // Already-handled emails are a normal state too: one neutral summary line, never a row of "Not run" each. Any other skip stays listed.
  const handledCount = skipped.filter(s => s.code === "handled").length;
  const skippedRows = skipped.filter(s => s.code !== "gone" && s.code !== "handled");
  const reasons = (
    (skipped.length > 0 || (stepsNote && (n === 0 || !hasMailSteps))) && (
      <ul className="rn-list" aria-label="Why emails were not run" data-testid="run-now-skipped">
        {stepsNote && <li className="rn-item rn-warn" data-testid="run-now-steps-note"><span>{stepsNote}</span></li>}
        {goneCount > 0 && <li className="rn-item rn-neutral" data-testid="run-now-gone"><span className="rn-muted">{goneCount === 1 ? "1 example is no longer in your inbox — nothing to do." : `${goneCount} examples are no longer in your inbox — nothing to do.`}</span></li>}
        {handledCount > 0 && <li className="rn-item rn-neutral" data-testid="run-now-handled"><span className="rn-muted">{handledCount} already handled</span></li>}
        {skippedRows.map(s => <li key={s.itemId} className="rn-item rn-neutral" data-testid={`run-skip-${s.itemId}`}><span className="rn-who">{s.sender}</span> <span className="rn-muted">{s.subject}</span><div className="rn-lines"><span>Not run: {s.reason}</span></div></li>)}
      </ul>
    )
  );

  return (
    <section className="rn" aria-label="Run now" data-testid="run-now">
      {phase.name === "idle" && (
        <div className="rn-row">
          <Button size="sm" disabled={!!reason || n === 0 || busy} onClick={() => setPhase({ name: "confirm" })}>{n === 0 ? "No matching emails to run on" : training ? (hasMailSteps ? `Propose actions for ${n} matching emails` : `Propose a note update from ${n} matching emails`) : `Run now on ${n} emails`}</Button>
          {reason && <p className="rn-muted" data-testid="run-now-reason">{reason}</p>}
          {!reason && n > 0 && training && <p className="rn-muted" data-testid="run-now-training-hint">Baby monitor: {hasMailSteps ? "mail actions wait for your approval" : "nothing is changed until you approve"}{noteSteps.length ? hasMailSteps ? "; the note is drafted now but only changes when you approve the proposed update." : ": the note is drafted now but only changes when you approve the proposed update." : "."}</p>}
          {!reason && n > 0 && !training && <p className="rn-muted">Runs this bucket's steps on its positive examples that are still in your inbox, whatever its mode.</p>}
        </div>
      )}
      {phase.name === "idle" && !reason && reasons}
      {phase.name === "confirm" && (
        <div className="rn-confirm" role="group" aria-label="Confirm run">
          <p data-testid="run-now-confirm">{training ? `${hasMailSteps ? `Propose actions for ${n} emails? Mail actions do not run: each proposal waits for your approval in the to-check list.` : `Propose a note update from ${n} emails?`}${noteSteps.length ? ` A note pass does run: an agent reads the emails and drafts the update in one pass, but the note itself only changes when you approve the proposed update.` : ""}` : `Run on ${n} emails? Archives can be undone.${noteSteps.length ? ` The note is updated from all ${n} emails in one pass.` : ""}${irreversible ? " Unsubscribes can't be undone." : ""}`}</p>
          <div className="rn-row">
            <Button size="sm" onClick={() => void run()}>{training ? (hasMailSteps ? "Propose actions" : "Propose update") : "Run now"}</Button>
            <Button size="sm" variant="ghost" onClick={() => { setPhase({ name: "idle" }); setError(undefined); }}>Cancel</Button>
          </div>
        </div>
      )}
      {phase.name === "starting" && <p role="status" className="rn-progress" data-testid="run-now-progress"><Loader2 className="rn-spin" size={14} aria-hidden="true" />Starting…</p>}
      {phase.name === "note" && (
        <p role="status" className="rn-progress" data-testid="run-now-progress"><Loader2 className="rn-spin" size={14} aria-hidden="true" />
          {`Updating note${phase.of > 1 ? ` ${phase.step} of ${phase.of}` : ""}: "${phase.title}" from ${phase.emails} email${phase.emails === 1 ? "" : "s"}…`}</p>
      )}
      {noteLines.length > 0 && (
        <ul className="rn-list" aria-label="Note results" data-testid="run-now-notes">
          {noteLines.map((l, i) => <li key={i} className={`rn-item rn-${l.tone === "ok" ? "ok" : l.tone}`} role={l.tone === "error" ? "alert" : undefined}><span>{l.tone === "ok" ? "✓ " : l.tone === "warn" ? "⚠ " : "✗ "}{l.text}</span></li>)}
        </ul>
      )}
      {phase.name === "running" && (
        <div className="rn-progress-wrap" aria-busy="true">
          <p role="status" className="rn-progress" data-testid="run-now-progress"><Loader2 className="rn-spin" size={14} aria-hidden="true" />Running {Math.min(phase.done + 1, phase.total)} of {phase.total}{phase.current ? `: ${phase.current.sender}, "${phase.current.subject}"` : ""}</p>
          <div className="rn-bar" role="progressbar" aria-valuemin={0} aria-valuemax={phase.total} aria-valuenow={phase.done}><div className="rn-bar-fill" style={{ width: `${phase.total ? (phase.done / phase.total) * 100 : 0}%` }} /></div>
        </div>
      )}
      {(phase.name === "note" || phase.name === "running") && hasMailSteps && (
        <ul className="rn-list rn-queue" aria-label="Run queue" data-testid="run-now-queue">
          {targets.map(t => {
            const row = rows.find(r => r.itemId === t.id);
            const current = phase.name === "running" && phase.current?.itemId === t.id && !row;
            const mark = row ? (row.kind === "error" ? "✗" : row.awaiting ? "◔" : row.kind === "warn" ? "⚠" : "✓") : current ? "…" : "○";
            return <li key={t.id} className="rn-item rn-muted" data-testid={`run-queue-${t.id}`} data-state={row ? row.kind : current ? "running" : "waiting"}>{mark} <span className="rn-who">{senderOf(t)}</span> {t.title}{current ? ` (${steps.map(st => st.label || st.kind).join(", ")})` : ""}</li>;
          })}
        </ul>
      )}
      {phase.name === "undoing" && <p role="status" data-testid="run-now-progress">Undoing {Math.min(phase.done + 1, phase.total)} of {phase.total}</p>}
      {error && (
        <div className="rn-err" role="alert">
          <p>{error}</p>
          {phase.name === "confirm" && <Button size="sm" variant="outline" onClick={() => void run()}>Retry</Button>}
        </div>
      )}
      {rows.length > 0 && (
        <ul className="rn-list" aria-label="Run results">
          {rows.map(r => (
            <li key={r.itemId} className={`rn-item rn-${r.kind}`} data-testid={`run-row-${r.itemId}`}>
              <span className="rn-who">{r.sender}</span> <span className="rn-muted">{r.subject}</span>
              <div className="rn-lines">{r.lines.map((l, i) => <span key={i}>{l}</span>)}</div>
            </li>
          ))}
        </ul>
      )}
      {phase.name === "done" && reasons}
      {(phase.name === "done" || phase.name === "undone") && (
        <div className="rn-row">
          {phase.name === "done" && <p data-testid="run-now-summary" role="status">{summary}</p>}
          {phase.name === "undone" && <p role="status" data-testid="run-now-summary">Undone for {undoable.length} emails. They are back in your inbox.</p>}
          {phase.name === "done" && awaitingCount > 0 && onReviewProposals && <Button size="sm" variant="outline" data-testid="run-now-review" onClick={onReviewProposals}>Review {awaitingCount} in the to-check list</Button>}
          {phase.name === "done" && undoable.length > 0 && <Button size="sm" variant="outline" disabled={busy} onClick={() => void undoAll()}>Undo all</Button>}
          <Button size="sm" variant="ghost" onClick={() => { setPhase({ name: "idle" }); setRows([]); setNoteLines([]); setError(undefined); setFrozen(undefined); }}>Close</Button>
        </div>
      )}
    </section>
  );
}
