import { createContext, type ReactNode } from 'react';
import { Check, CircleAlert, X } from 'lucide-react';
import type { TranscriptItem } from './transcript';

/** One answered approval, shown as a compact line in the conversation at the time it was answered. */
export type DecisionNote = { id: string; at: number; status: 'approved' | 'declined' | 'failed'; summary: string; error?: string | null };

/** Answered approvals for the open conversation. Provided by the page that owns the approvals (Master Chief). */
export const DecisionNotesContext = createContext<readonly DecisionNote[]>([]);

const itemAt = (item: TranscriptItem) => (item.kind === 'tools' ? item.messages[0]?.at : item.message.at) ?? null;

/**
 * Places each note before the first item created after it (items without a time are skipped).
 * Notes newer than every item go under `end`. Pure and stable, so a reload lands them identically.
 */
export function placeDecisions(items: readonly TranscriptItem[], notes: readonly DecisionNote[]) {
  const before = new Map<string, DecisionNote[]>();
  const end: DecisionNote[] = [];
  for (const note of [...notes].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))) {
    const anchor = items.find(item => { const at = itemAt(item); return at !== null && at > note.at; });
    if (anchor) before.set(anchor.id, [...(before.get(anchor.id) ?? []), note]);
    else end.push(note);
  }
  return { before, end };
}

const LABEL = { approved: 'Approved', declined: 'Declined', failed: 'Failed' } as const;

export function DecisionNoteRow({ note }: { note: DecisionNote }): ReactNode {
  const Icon = note.status === 'approved' ? Check : note.status === 'declined' ? X : CircleAlert;
  return <p className="decision-note" data-status={note.status} role={note.status === 'failed' ? 'alert' : 'status'} aria-label={`${LABEL[note.status]}: ${note.summary}`}>
    <Icon size={12} aria-hidden="true" />
    <span>{LABEL[note.status]}: {note.summary}{note.status === 'failed' && note.error ? ` — ${note.error}` : ''}</span>
  </p>;
}
