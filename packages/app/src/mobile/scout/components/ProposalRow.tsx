import { Button } from '@freddai/ui/components/button';
import type { Proposal } from '../../../desktop/scout/auto-api';
import { STALE_BANNER, stateLabel, undoBlocker } from '../../../desktop/scout/proposals/proposals-model';
import { notRunReason, readCheckErrors, waitingForRead, WAITING_READ } from '../../../desktop/scout/rules/run-log-model';
import type { Item } from '../../../desktop/scout/types';
import { InboxChip } from './InboxChip';
import type { ProposalActions } from './use-proposal-actions';
import { draftProblem, failureText, isOpenProposal, proposalSummary, sendsMail, senderOf, shortAgo } from './scout-format';

/** What a proposal is doing right now, in words: running, done, failed, or the error of the last tap. */
export function ProposalStatus({ proposal, actions }: { proposal: Proposal; actions: ProposalActions }) {
  const row = actions.row(proposal.id);
  const failure = proposal.state === 'failed' || proposal.state === 'partial' ? failureText(proposal) : undefined;
  const blocker = proposal.state === 'executed' || proposal.state === 'partial' ? undoBlocker(proposal) : undefined;
  return <div className="scout-status">
    {proposal.state === 'stale' && isOpenProposal(proposal) && <p className="scout-note">{STALE_BANNER}</p>}
    {!isOpenProposal(proposal) && <p className="scout-state" data-state={proposal.state} role="status">
      {waitingForRead(proposal) ? WAITING_READ : proposal.state === 'executing' || proposal.state === 'approved' ? 'Running…' : stateLabel(proposal)}
    </p>}
    {notRunReason(proposal) && <p className="scout-note" role="status" data-testid="not-run-reason">{notRunReason(proposal)}</p>}
    {readCheckErrors(proposal).map(e => <p key={e} className="scout-error" role="alert">{e}</p>)}
    {failure && <p className="scout-error" role="alert">{failure}</p>}
    {row.note && <p className="scout-note" role="status">{row.note}</p>}
    {blocker && <p className="scout-note">{blocker}</p>}
    {row.error && <p className="scout-error" role="alert">{row.error}</p>}
  </div>;
}

/**
 * The buttons a proposal offers on the phone. A proposal that sends or forwards mail never sends in one tap: on the list its main button
 * is "Review & send" (it opens the item sheet, `onReview`); the sheet shows the outgoing message and offers "Approve & send", but only
 * when that message could be read. Every button is disabled while any request on the row is in flight.
 */
export function ProposalButtons({ proposal, actions, onReview }: { proposal: Proposal; actions: ProposalActions; onReview?: () => void }) {
  const row = actions.row(proposal.id);
  const busy = !!row.busy;
  const sends = sendsMail(proposal);
  const problem = sends ? draftProblem(proposal) : undefined;
  const label = (b: NonNullable<typeof row.busy>, idle: string, working: string) => row.busy === b ? working : idle;
  /** The approve (or retry) button: plain on mail that stays put, "Review & send" on the list, "Approve & send" in the sheet. */
  const main = (retry: boolean) => {
    if (!sends) return <Button size="sm" disabled={busy} onClick={() => void actions.approve(proposal)}>{label('approve', retry ? 'Retry' : 'Approve', retry ? 'Retrying…' : 'Approving…')}</Button>;
    if (onReview) return <Button size="sm" disabled={busy} onClick={onReview}>Review &amp; send</Button>;
    if (problem) return <p className="scout-send-problem scout-error" role="alert">{problem}</p>;
    return <Button size="sm" disabled={busy} onClick={() => void actions.approve(proposal)}>{label('approve', retry ? 'Retry & send' : 'Approve & send', 'Sending…')}</Button>;
  };
  if (isOpenProposal(proposal)) {
    return <div className="scout-buttons">
      {proposal.state === 'pending' && main(false)}
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void actions.ignore(proposal)}>{label('ignore', 'Ignore', 'Ignoring…')}</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void actions.notNow(proposal)}>{label('snooze', 'Not now', 'Snoozing…')}</Button>
    </div>;
  }
  const undoable = (proposal.state === 'executed' || proposal.state === 'partial') && proposal.undoable !== false;
  const retry = proposal.state === 'failed' || proposal.state === 'partial';
  if (!retry && !undoable) return null;
  return <div className="scout-buttons">
    {retry && main(true)}
    {undoable && <Button size="sm" variant="outline" disabled={busy} onClick={() => void actions.undo(proposal)}>{label('undo', 'Undo', 'Undoing…')}</Button>}
  </div>;
}

/** One proposal as a list row: tap the main part to open it, buttons underneath. */
export function ProposalRow({ proposal, item, actions, onOpen, now, inbox }: { proposal: Proposal; item?: Item; actions: ProposalActions; onOpen: () => void; now: number; /** The inbox the mail came from, shown while "All inboxes" is selected. */ inbox?: string }) {
  const sender = senderOf(item) || (proposal.item_id.startsWith('note:') ? 'Note' : 'Unknown sender');
  const subject = item?.title || proposal.evidence[0]?.text || '(email no longer in your inbox)';
  return <li className="scout-row" data-testid={`proposal-${proposal.id}`}>
    <button type="button" className="scout-row-main" onClick={onOpen} aria-label={`Open ${sender}: ${subject}`}>
      <span className="scout-row-head"><b className="scout-trunc">{sender}</b><span className="scout-muted">{shortAgo(item?.receivedAt ?? proposal.created_at, now)}</span></span>
      <span className="scout-subject scout-trunc">{subject}</span>
      <span className="scout-summary scout-trunc">{proposalSummary(proposal)}</span>
      {inbox && <InboxChip name={inbox} />}
    </button>
    <ProposalStatus proposal={proposal} actions={actions} />
    <ProposalButtons proposal={proposal} actions={actions} onReview={onOpen} />
  </li>;
}
