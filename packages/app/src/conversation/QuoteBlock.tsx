import { X } from 'lucide-react';
import type { Quote } from './quote';
import { quoteAuthorLabel } from './quote';
import './QuoteBlock.css';

export type QuoteJumpStatus = 'finding' | 'missing';

/** One quoted message at the top of a bubble: accent bar, author, two-line excerpt. Clicking jumps to the original. */
export function QuoteBlock({ quote, agentName, status, onJump }: { quote: Quote; agentName?: string; status?: QuoteJumpStatus; onJump?: () => void }) {
  const label = quoteAuthorLabel(quote.author, agentName);
  return <div className="quote-block-wrap">
    <button type="button" className="quote-block" data-author={quote.author} aria-label={`Go to quoted message from ${label}`} aria-busy={status === 'finding' || undefined} onClick={onJump}>
      <span className="quote-block-author">{label}</span>
      <span className="quote-block-excerpt">{quote.excerpt}</span>
    </button>
    {status && <small className="quote-block-status" role="status">{status === 'finding' ? 'Finding original…' : 'Original not available'}</small>}
  </div>;
}

/** The quote waiting above the composer. */
export function QuoteChip({ quote, agentName, onDismiss }: { quote: Quote; agentName?: string; onDismiss: () => void }) {
  const label = quoteAuthorLabel(quote.author, agentName);
  return <div className="quote-chip" role="group" aria-label={`Quoting ${label}`}>
    <span className="quote-chip-text"><span className="quote-chip-author">{label}</span><span className="quote-chip-excerpt">{quote.excerpt}</span></span>
    <button type="button" className="quote-chip-dismiss" aria-label="Remove quote" title="Remove quote" onClick={onDismiss}><X size={14} aria-hidden="true" /></button>
  </div>;
}
