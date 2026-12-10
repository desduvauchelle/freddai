import { Button } from "@freddai/ui/components/button";
import type { ReactNode } from "react";
import type { Item } from "../types";
import type { ActionPreview } from "../auto-api";
import { actionChain, actionLine, argsText, isNoteProposal, noteProposalContent, noteSummary, OUTGOING_UNDO_TEXT, outgoingMail, primaryLabel, STATE_LABEL, STALE_BANNER, STEP_LABEL, stepErrors, stepSummary, stepTone, supportLabel, undoBlocker, type ProposalView } from "./proposals-model";
import type { CardState, ProposalsController } from "./useProposals";
import { runningSkillOf } from "../inflow/approve-item";
import { SKILL_AWAITING } from "../rules/run-log-model";
import "./proposals.css";

export const isStale = (p: ProposalView, card: CardState): boolean => card.stale || p.state === "stale";

function resultFor(p: ProposalView, a: ActionPreview): string | undefined {
  return p.results.find(r => r.step_id === a.step_id)?.state;
}
function threadFor(p: ProposalView, a: ActionPreview): string | undefined {
  const t = p.results.find(r => r.step_id === a.step_id)?.evidence?.thread;
  return typeof t === "string" && t ? t : undefined;
}
function modelNoteFor(p: ProposalView, a: ActionPreview): string | undefined {
  const n = p.results.find(r => r.step_id === a.step_id)?.evidence?.note;
  return typeof n === "string" && n ? n : undefined;
}
function errorFor(p: ProposalView, a: ActionPreview): string | undefined {
  return p.results.find(r => r.step_id === a.step_id)?.error;
}

export function SupportBadge({ support }: { support: ActionPreview["support"] }) {
  return <span className={`prp-badge prp-badge-${support}`} data-testid="support-badge">{supportLabel(support)}</span>;
}

/** Host step log: one row per action with the state the host reported (done / held / failed / uncertain). */
export function ProposalStepLog({ proposal, onOpenThread }: { proposal: ProposalView; onOpenThread?: (threadId: string) => void }) {
  const decided = proposal.state !== "pending" && proposal.state !== "stale";
  return (
    <ol className="prp-steps" aria-label="Host step log" data-testid="proposal-step-log">
      {proposal.actions.map((a, i) => {
        const raw = resultFor(proposal, a);
        const tone = raw ? stepTone(raw) : decided ? "pending" : null;
        return (
          <li key={a.step_id} className="prp-step">
            <span className="prp-step-n">{String(i + 1).padStart(2, "0")}</span>
            <span className="prp-step-text">{actionLine(a)}{noteSummary(a) && <span className="prp-muted" data-testid="note-summary"> · {noteSummary(a)}</span>}{stepSummary(a, proposal.results.find(r => r.step_id === a.step_id)) && <span className="prp-muted" data-testid="step-summary"> · {stepSummary(a, proposal.results.find(r => r.step_id === a.step_id))}</span>}</span>
            {tone ? <span className={`prp-state prp-state-${tone}`}>{proposal.results.find(r => r.step_id === a.step_id)?.awaiting_approval ? SKILL_AWAITING : STEP_LABEL[tone]}</span> : <span className="prp-state prp-state-pending">Waits for your OK</span>}
            {errorFor(proposal, a) && <span className="prp-step-error" role="alert">{errorFor(proposal, a)}</span>}
            {a.kind === "use_skill" && modelNoteFor(proposal, a) && <span className="prp-muted" data-testid="skill-model-note">{modelNoteFor(proposal, a)}</span>}
            {a.kind === "use_skill" && threadFor(proposal, a) && (onOpenThread
              ? <button type="button" className="prp-link" data-testid="open-skill-thread" onClick={() => onOpenThread(threadFor(proposal, a)!)}>Open thread</button>
              : <span className="prp-muted" data-testid="skill-thread-id">Thread {threadFor(proposal, a)}</span>)}
          </li>
        );
      })}
    </ol>
  );
}

/** The exact account and recipients, shown before anything runs. */
export function ProposalTargets({ proposal }: { proposal: ProposalView }) {
  return (
    <section className="prp prp-targets" aria-label="Exact targets" data-testid="proposal-targets">
      <h4 className="prp-eyebrow">Exact targets</h4>
      {proposal.actions.map(a => (
        <dl key={a.step_id} className="prp-kv">
          <dt>Action</dt><dd>{a.tool ?? a.kind}</dd>
          <dt>Account</dt><dd>{a.account ?? "Not set"}</dd>
          <dt>{a.kind.match(/send|forward|reply|email/i) ? "Recipients" : "Destination"}</dt><dd>{a.destination ?? "Not set"}</dd>
        </dl>
      ))}
    </section>
  );
}

/** A pending send or forward, spelled out: who gets it, the subject, the full text, and that it cannot be undone. */
export function OutgoingMailBlock({ action, heldReason }: { action: ActionPreview; heldReason?: string | null }) {
  const m = outgoingMail(action);
  if (!m) return null;
  return (
    <div className="prp-outgoing" role="group" aria-label={m.mode === "forward" ? "Forwarded email" : "Email to send"} data-testid={`outgoing-${action.step_id}`}>
      <p className="prp-eyebrow">{m.mode === "forward" ? "Forwards this email to:" : "To:"}</p>
      <p data-testid="outgoing-to">{m.to.length ? m.to.join(", ") : "No recipient"}</p>
      <p data-testid="outgoing-subject"><b>Subject:</b> {m.subject ?? (m.mode === "forward" ? "Fwd: original subject" : "Re: original subject")}</p>
      {m.body.trim() ? <pre className="prp-outgoing-body" data-testid="outgoing-body">{m.body}</pre> : <p className="prp-muted" data-testid="outgoing-body">{m.mode === "forward" ? "No note added above the forwarded mail." : "No text."}</p>}
      <p className="prp-reason" data-testid="outgoing-undo">{OUTGOING_UNDO_TEXT}</p>
      {heldReason && <p className="prp-reason" data-testid="held-reason">Held: {heldReason}</p>}
    </div>
  );
}

export function ProposalCall({ proposal, card, onOpenBucket, onOpenThread, showLog = true }: { proposal: ProposalView; card: CardState; onOpenBucket?: (bucketId: string) => void; onOpenThread?: (threadId: string) => void; showLog?: boolean }) {
  const stale = isStale(proposal, card);
  const decided = !["pending", "stale"].includes(proposal.state);
  return (
    <div className="prp prp-call" data-testid="proposal-call">
      <div className="prp-head">
        <span className="prp-eyebrow prp-orange">My call</span>
        {proposal.occurrences != null && proposal.occurrences > 1 && <span className="prp-seen" data-testid="seen">seen {proposal.occurrences}×</span>}
        {decided && <span className={`prp-state prp-state-${proposal.state}`}>{STATE_LABEL[proposal.state]}</span>}
      </div>
      {stale && (
        <div className="prp-stale" role="alert">
          {STALE_BANNER}{onOpenBucket && <> <button type="button" className="prp-link" onClick={() => onOpenBucket(proposal.bucket_id)}>Open bucket</button></>}
        </div>
      )}
      {showLog && decided ? <ProposalStepLog proposal={proposal} onOpenThread={onOpenThread} /> : (
        <ul className="prp-actions" aria-label="Proposed actions">
          {proposal.actions.map(a => (
            <li key={a.step_id} className="prp-action">
              <div className="prp-action-row"><span className="prp-action-text">{actionLine(a)}</span><SupportBadge support={a.support} /></div>
              {noteSummary(a) && <p className="prp-muted" data-testid="note-summary">Update note: {noteSummary(a)}</p>}
              {stepSummary(a) && <p className="prp-muted" data-testid="step-summary">{stepSummary(a)}</p>}
              {a.args != null && <details className="prp-args"><summary>Details</summary><pre>{argsText(a.args)}</pre></details>}
            </li>
          ))}
        </ul>
      )}
      {proposal.evidence.length > 0 && (
        <ul className="prp-evidence" aria-label="Evidence">
          {proposal.evidence.map((e, i) => <li key={i}><q>{e.text}</q> <span className="prp-muted">{e.source}</span></li>)}
        </ul>
      )}
      {!decided && proposal.actions.filter(a => outgoingMail(a)).map((a, i) => <OutgoingMailBlock key={a.step_id} action={a} heldReason={i === 0 ? proposal.held_reason : undefined} />)}
      {proposal.held_reason && !(!decided && proposal.actions.some(a => outgoingMail(a))) && <p className="prp-reason" data-testid="held-reason">Held: {proposal.held_reason}</p>}
      {proposal.stop_reason && <p className="prp-reason" data-testid="stop-reason">Stopped for you: {proposal.stop_reason}</p>}
      {card.note && <p className="prp-muted" role="status">{card.note}</p>}
    </div>
  );
}

export interface ProposalButtonsProps {
  proposal: ProposalView;
  controller: ProposalsController;
  /** Extra buttons (Edit, Suggest automation) supplied by the host screen. */
  extra?: ReactNode;
  className?: string;
  primaryClassName?: string;
}

/** Approve / Ignore / Not now wired to the host. Disabled while in flight, stale, or already decided. */
export function ProposalButtons({ proposal, controller, extra, className, primaryClassName }: ProposalButtonsProps) {
  const card = controller.card(proposal.id);
  const stale = isStale(proposal, card);
  const open = proposal.state === "pending" && !stale;
  const off = card.busy || !open;
  const label = proposal.state === "pending" || stale ? primaryLabel(proposal.actions) : proposal.state === "approved" || proposal.state === "executing" ? "Running…" : STATE_LABEL[proposal.state];
  return (
    <div className={className ?? "prp-buttons"}>
      <Button className={primaryClassName} disabled={off} onClick={() => void controller.approve(proposal.id)}>{card.busy ? "Working…" : label}</Button>
      <div className="prp-buttons-row">
        {extra}
        <Button size="sm" variant="outline" disabled={off} onClick={() => void controller.ignore(proposal.id)}>Ignore</Button>
        <Button size="sm" variant="ghost" disabled={off} onClick={() => void controller.notNow(proposal.id)}>Not now</Button>
      </div>
      {card.error && !stale && <p className="prp-error" role="alert">{card.error}</p>}
    </div>
  );
}

export function ProposalToast({ controller }: { controller: ProposalsController }) {
  if (!controller.notice) return null;
  return <div className="prp-toast" role="status" data-testid="proposal-toast">{controller.notice}</div>;
}

/** Compact card for a proposal whose inbox item is not in the inbox file. */
export function OrphanProposal({ proposal, controller, bucketName, onOpenBucket }: { proposal: ProposalView; controller: ProposalsController; bucketName?: string; onOpenBucket?: (id: string) => void }) {
  const card = controller.card(proposal.id);
  // A Baby monitor note rewrite has no inbox email by design (item `note:<id>`): show it as the note update it is.
  if (isNoteProposal(proposal)) return <ul className="prp-orphan" data-testid={`orphan-${proposal.id}`}><NoteProposalRow proposal={proposal} controller={controller} noteTitle={bucketName ?? proposal.bucket_id} bucketName={bucketName} /></ul>;
  return (
    <div className="prp prp-orphan" data-testid={`orphan-${proposal.id}`}>
      <div className="prp-head"><strong>{bucketName ?? proposal.bucket_id}</strong><span className="prp-muted">item {proposal.item_id} is not in the inbox file</span></div>
      <ProposalCall proposal={proposal} card={card} onOpenBucket={onOpenBucket} />
      <ProposalButtons proposal={proposal} controller={controller} />
    </div>
  );
}

/**
 * A Baby monitor note rewrite waiting for the owner (item id `note:<id>`, no inbox email). Shows what is proposed (before / after, expandable) and
 * Approve / Reject through the same respond API as email proposals. Approving is what writes the note; Reject leaves it as it is.
 */
export function NoteProposalRow({ proposal, controller, noteTitle, currentMarkdown, bucketName }: { proposal: ProposalView; controller: ProposalsController; noteTitle: string; currentMarkdown?: string; bucketName?: string }) {
  const card = controller.card(proposal.id);
  const { markdown, summary } = noteProposalContent(proposal);
  const stale = isStale(proposal, card);
  const open = proposal.state === "pending" && !stale;
  const off = card.busy || !open;
  const errors = stepErrors(proposal);
  return (
    <li className="prp prp-note-proposal" data-testid={`note-proposal-${proposal.id}`}>
      <div className="prp-head">
        <strong>Note update proposed: {noteTitle}</strong>
        {bucketName && <span className="prp-muted">{bucketName}</span>}
        {!open && <span className={`prp-state prp-state-${proposal.state}`}>{STATE_LABEL[proposal.state]}</span>}
      </div>
      {summary && <p className="prp-muted" data-testid="note-proposal-summary">{summary}</p>}
      {markdown !== undefined && (
        <details className="prp-args" data-testid="note-proposal-diff">
          <summary>Show proposed text</summary>
          <div className="prp-note-diff">
            <div><h5 className="prp-eyebrow">Current note</h5><pre data-testid="note-proposal-before">{currentMarkdown?.trim() ? currentMarkdown : "(empty)"}</pre></div>
            <div><h5 className="prp-eyebrow">Proposed note</h5><pre data-testid="note-proposal-after">{markdown.trim() ? markdown : "(empty)"}</pre></div>
          </div>
        </details>
      )}
      {stale && <div className="prp-stale" role="alert">{STALE_BANNER}</div>}
      {proposal.held_reason && open && <p className="prp-reason" data-testid="held-reason">Held: {proposal.held_reason}</p>}
      {errors.map((e, i) => <p key={i} className="prp-error" role="alert">{e}</p>)}
      {card.error && !stale && <p className="prp-error" role="alert">{card.error}</p>}
      {(open || proposal.state === "stale") && (
        <div className="prp-buttons-row">
          <Button size="sm" disabled={off} aria-label={`Approve note update: ${noteTitle}`} onClick={() => void controller.approve(proposal.id)}>{card.busy ? "Working…" : "Approve"}</Button>
          <Button size="sm" variant="outline" disabled={card.busy} aria-label={`Reject note update: ${noteTitle}`} onClick={() => void controller.ignore(proposal.id)}>Reject</Button>
        </div>
      )}
    </li>
  );
}

/**
 * What happened after approval: running, `Done · Undo` (Undo disabled with the reason when the host says nothing can be reversed),
 * the host's step errors in red for failed/partial runs, or "Restored to inbox" after an undo.
 */
export function ProposalOutcome({ proposal, controller, onUndo }: { proposal: ProposalView; controller: ProposalsController; onUndo?: (proposalId: string) => void }) {
  const card = controller.card(proposal.id);
  const st = proposal.state;
  if (st === "approved" || st === "executing") {
    if (proposal.results.some(r => r.awaiting_approval)) return <span className="prp-outcome prp-state-executing" role="status">{SKILL_AWAITING}</span>;
    const skill = runningSkillOf(proposal); return <span className="prp-outcome prp-state-executing" role="status">{skill ? `Running: ${skill}…` : "Running…"}</span>; }
  if (st === "undone") return <span className="prp-outcome prp-outcome-undone" role="status">Restored to inbox</span>;
  const errors = stepErrors(proposal);
  const blocked = undoBlocker(proposal);
  const ran = st === "executed" || st === "partial";
  return (
    <div className="prp-outcome-wrap">
      {ran && (
        <span className="prp-outcome prp-state-executed">
          {st === "partial" ? STATE_LABEL.partial : "Done"} ·{" "}
          <button type="button" className="prp-link" disabled={!!blocked || card.busy || !onUndo} title={blocked} onClick={() => onUndo?.(proposal.id)}>{card.busy ? "Undoing…" : "Undo"}</button>
          {blocked && <span className="prp-muted"> {blocked}</span>}
        </span>
      )}
      {st === "failed" && <span className="prp-outcome prp-state-failed">{STATE_LABEL.failed}</span>}
      {errors.map((e, i) => <p key={i} className="prp-error" role="alert">{e}</p>)}
      {card.error && <p className="prp-error" role="alert">{card.error}</p>}
    </div>
  );
}

/** Colour band of a 0..1 match confidence: grey under 70%, amber 70 to 89%, green from 90%. */
export function confidenceTone(value: number): "low" | "mid" | "high" {
  const pct = Math.round(value * 100);
  return pct >= 90 ? "high" : pct >= 70 ? "mid" : "low";
}
/** "92%" chip for how sure Scout is that the item belongs to this bucket; renders nothing without a confidence. */
export function ConfidenceChip({ value }: { value?: number }) {
  if (typeof value !== "number" || Number.isNaN(value)) return null;
  return <span className={`prp-conf prp-conf-${confidenceTone(value)}`} data-testid="confidence-chip" data-tone={confidenceTone(value)} title="How sure Scout is that this belongs in the bucket">{Math.round(value * 100)}%</span>;
}

export interface ProposalRowProps {
  /** The host proposal for this email, when it has one. Without it the row runs `onApprove` / `onSkip` (the local Inflow decision). */
  proposal?: ProposalView;
  controller?: ProposalsController;
  title: string;
  sender?: string;
  /** "denis@x.com · 6:22 PM" */
  meta?: string;
  /** The item's 0..1 match confidence; the chip is hidden when absent. */
  confidence?: number;
  /** Scout's action for this email in plain words (defaults to the proposal's action chain). */
  action?: string;
  /** Why it did not run on its own: shown amber as "Needs you: …". */
  stopReason?: string;
  /** With `onSelect`, the row shows a checkbox (only while it can still be decided). */
  selected?: boolean;
  onSelect?: (selected: boolean) => void;
  onOpen?: () => void;
  onUndo?: (proposalId: string) => void;
  onApprove?: () => void;
  onSkip?: () => void;
  /** Outcome text once decided locally ("Approved", "Skipped"); the row dims and keeps its place. */
  done?: string;
  /** A failure the row must show (a move that did not save, a decision that failed). */
  error?: string;
  /** "Not this bucket" menu, rendered after Approve / Skip. */
  menu?: ReactNode;
  disabled?: boolean;
  testId?: string;
}

/** One email per row in a bucket checklist: checkbox, sender, title, time, Scout's action, then Approve / Skip / menu or the outcome with Undo. */
export function ProposalRow({ proposal, controller, title, sender, meta, confidence, action, stopReason, selected, onSelect, onOpen, onUndo, onApprove, onSkip, done, error, menu, disabled, testId }: ProposalRowProps) {
  const card = proposal && controller ? controller.card(proposal.id) : undefined;
  const stale = !!proposal && !!card && isStale(proposal, card);
  const decided = !!proposal && !["pending", "stale"].includes(proposal.state);
  const finished = decided || !!done;
  // A failed or partial run can be re-run explicitly: the host then repeats only the steps that did not succeed.
  const retry = !!proposal && (proposal.state === "failed" || proposal.state === "partial");
  const open = (!finished || retry) && !card?.busy && !stale && !disabled;
  const approve = () => (proposal && controller ? void controller.approve(proposal.id) : onApprove?.());
  const skip = () => (proposal && controller ? void controller.ignore(proposal.id) : onSkip?.());
  const why = stopReason ?? proposal?.stop_reason;
  // A decided row already lists the proposal's own step errors; do not repeat the same text from the row-level error.
  const err = (!decided && !stale ? card?.error : undefined) ?? (decided && error && stepErrors(proposal!).includes(error) ? undefined : error);
  return (
    <div className="prp-row prp-rv" data-testid={testId ?? (proposal ? `proposal-row-${proposal.id}` : undefined)} data-state={proposal?.state} data-done={finished || undefined}>
      {onSelect && <input type="checkbox" className="prp-check" aria-label={`Select ${title}`} checked={!!selected && (!finished || retry)} disabled={!open} onChange={e => onSelect(e.target.checked)} />}
      <div className="prp-row-main">
        <div className="prp-rv-line">
          {sender && <strong className="prp-rv-sender">{sender}</strong>}
          {onOpen ? <button type="button" className="prp-row-title" onClick={onOpen}>{title}</button> : <span className="prp-row-title">{title}</span>}
          <ConfidenceChip value={confidence} />
          {meta && <span className="prp-muted prp-rv-meta">{meta}</span>}
        </div>
        <div className="prp-rv-sub">
          {(action ?? (proposal ? actionChain(proposal) : "")) && <span className="prp-chain" data-testid="action-chain">{action ?? actionChain(proposal!)}</span>}
          {why && <span className="prp-rv-needs" data-testid="needs-you">Needs you: {why}</span>}
          {proposal?.held_reason && <span className="prp-rv-needs" data-testid="held-reason">Held: {proposal.held_reason}</span>}
        </div>
      </div>
      {decided ? <>
        <ProposalOutcome proposal={proposal!} controller={controller!} onUndo={onUndo} />
        {retry && <div className="prp-row-buttons"><Button size="sm" variant="outline" disabled={!open} onClick={approve}>{card?.busy ? "Working…" : "Retry"}</Button></div>}
      </> : done ? <span className="prp-outcome" role="status">{done}</span> : (
        <div className="prp-row-buttons">
          <Button size="sm" disabled={!open} onClick={approve}>{card?.busy ? "Working…" : "Approve"}</Button>
          <Button size="sm" variant="outline" disabled={!open} onClick={skip}>Skip</Button>
          {menu}
        </div>
      )}
      {err && <p className="prp-error prp-rv-err" role="alert">{err}</p>}
      {stale && !finished && <p className="prp-muted prp-rv-err">{STALE_BANNER}</p>}
    </div>
  );
}

/** Undo for an item a bucket ran on (`proposalId` from the host write-back). Disabled with the reason when nothing can be reversed. */
export function UndoButton({ item, onUndo, className }: { item: Item; onUndo: (proposalId: string) => void; className?: string }) {
  const blocked = item.autoRun?.undoable === false ? "Unsubscribe can't be undone" : undefined;
  return (
    <button type="button" className={className ?? "prp-link"} disabled={!!blocked} title={blocked} aria-label={`Undo ${item.title}`}
      onClick={e => { e.stopPropagation(); if (item.proposalId) onUndo(item.proposalId); }}>Undo</button>
  );
}
