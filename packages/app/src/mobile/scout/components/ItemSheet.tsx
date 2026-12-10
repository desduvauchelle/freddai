import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@freddai/ui/components/sheet';
import type { CompanionClient } from '../../companion';
import type { Proposal } from '../../../desktop/scout/auto-api';
import { actionLine, isNoteProposal, noteProposalContent, OUTGOING_UNDO_TEXT, outgoingMail, stepSummary } from '../../../desktop/scout/proposals/proposals-model';
import { MessageMarkdown } from '../../../conversation/MessageMarkdown';
import { draftProblem, phoneActionLine, sendsMail, sentence } from './scout-format';
import { MailBody, type MailRef } from './MailBody';
import { ProposalButtons, ProposalStatus } from './ProposalRow';
import type { ProposalActions } from './use-proposal-actions';

export type ItemSheetProps = {
  client: CompanionClient;
  title: string;
  /** Sender and date line under the title. */
  subtitle?: string;
  /** The mail to show; omit for items that are not mail (a note proposal). */
  mail?: MailRef;
  proposal?: Proposal;
  /** With a proposal: the same action buttons as the list. Omit for a read-only view (Feed). */
  actions?: ProposalActions;
  /** Shown when there is no mail to load (a Slack message, a to-do). */
  fallbackText?: string;
  onClose: () => void;
};

/** Item detail on the phone: the email thread (read-only), what Scout proposes, and the proposal's buttons. No composer, no chat (Mac only). */
export function ItemSheet({ client, title, subtitle, mail, proposal, actions, fallbackText, onClose }: ItemSheetProps) {
  const sends = !!proposal && sendsMail(proposal) && ['pending', 'stale', 'failed', 'partial', 'approved', 'executing'].includes(proposal.state);
  const note = proposal && isNoteProposal(proposal) ? noteProposalContent(proposal) : undefined;
  return <Sheet open onOpenChange={o => { if (!o) onClose(); }}>
    <SheetContent side="bottom" className="companion-settings-sheet scout-sheet">
      <div className="companion-settings-grabber" aria-hidden="true" />
      <SheetHeader><SheetTitle className="scout-sheet-title">{title}</SheetTitle><SheetDescription>{subtitle ?? ' '}</SheetDescription></SheetHeader>
      <div className="scout-sheet-body">
        {proposal && sends && <OutgoingSection proposal={proposal} />}
        {proposal && <section className="scout-section" aria-label="Proposed actions">
          <h3>What Scout proposes</h3>
          <ol className="scout-steps">
            {proposal.actions.map(a => {
              const result = proposal.results.find(r => r.step_id === a.step_id);
              const line = stepSummary(a, result);
              return <li key={a.step_id}>
                <span>{phoneActionLine(a, actionLine(a))}{line && <span className="scout-muted"> · {line}</span>}</span>
                {result?.error && <span className="scout-error" role="alert">{result.error}</span>}
              </li>;
            })}
          </ol>
          {proposal.stop_reason && <p className="scout-note">{sentence(proposal.stop_reason)}</p>}
          {actions && <><ProposalStatus proposal={proposal} actions={actions} /><ProposalButtons proposal={proposal} actions={actions} /></>}
        </section>}
        {note?.markdown && <section className="scout-section"><h3>Proposed note</h3><MessageMarkdown text={note.markdown} /></section>}
        {mail && <section className="scout-section"><h3>Email</h3><MailBody client={client} mail={mail} /></section>}
        {!mail && !note && <p className="scout-muted">{fallbackText || 'This item has no email to show.'}</p>}
      </div>
    </SheetContent>
  </Sheet>;
}

/** What will go out, spelled out before any send is approved: recipients, subject and the full text (or, for a forward, who gets it and the note added). */
function OutgoingSection({ proposal }: { proposal: Proposal }) {
  const steps = proposal.actions.filter(a => outgoingMail(a));
  const problem = draftProblem(proposal);
  return <section className="scout-section" aria-label="Outgoing message" data-testid="outgoing">
    <h3>{steps.length > 1 ? 'Emails that will be sent' : 'Email that will be sent'}</h3>
    {steps.map(a => {
      const m = outgoingMail(a)!;
      const args = (a.args && typeof a.args === 'object' ? a.args : {}) as { cc?: unknown };
      const cc = Array.isArray(args.cc) ? args.cc.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
      return <div key={a.step_id} className="scout-outgoing-card" role="group" aria-label={m.mode === 'forward' ? 'Forwarded email' : 'Email to send'}>
        <p><b>{m.mode === 'forward' ? 'Forwards this email to: ' : 'To: '}</b><span data-testid="outgoing-to">{m.to.join(', ') || 'No recipient'}</span></p>
        {cc.length > 0 && <p><b>Cc: </b><span data-testid="outgoing-cc">{cc.join(', ')}</span></p>}
        <p><b>Subject: </b><span data-testid="outgoing-subject">{m.subject ?? (m.mode === 'forward' ? 'Fwd: original subject' : 'Re: original subject')}</span></p>
        {m.body.trim() ? <pre className="scout-outgoing-body" data-testid="outgoing-body">{m.body}</pre>
          : <p className="scout-muted" data-testid="outgoing-body">{m.mode === 'forward' ? 'No note added above the forwarded mail.' : 'No text.'}</p>}
      </div>;
    })}
    {problem && <p className="scout-error" role="alert">{problem}</p>}
    <p className="scout-note">{OUTGOING_UNDO_TEXT}</p>
  </section>;
}
