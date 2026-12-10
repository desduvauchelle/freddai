import { Mail } from 'lucide-react';

/** The inbox a row came from. Shown on rows while "All inboxes" is selected; the icon and the word "Inbox" in the name keep it from being colour or shape only. */
export function InboxChip({ name }: { name: string }) {
  return <span className="scout-inbox-chip" data-testid="inbox-chip" aria-label={`Inbox: ${name}`}><Mail aria-hidden size={12} /><span className="scout-trunc">{name}</span></span>;
}
