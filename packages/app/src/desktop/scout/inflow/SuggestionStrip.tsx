import { useState } from "react";
import { suggestionStripEntries, STRIP_CAP, visibleEntries } from "./suggestion-strip-model";
import type { ScoutState } from "../types";
import { inboxName } from "../source-display";

export interface SuggestionStripProps {
  state: ScoutState;
  /** Selected mail account source id, or "all". */
  selected: string;
  /** Accept: the selected account's source id is passed so the new bucket belongs to that one account ("all" = undefined, existing default applies). */
  onAccept?(bucketId: string, sourceId?: string): void;
  onDismiss?(bucketId: string): void;
}

const inboxLabel = (state: ScoutState, id: string): string => { const s = state.items.sources.find(x => x.id === id); return s ? inboxName(s) : id; };

/** Compact "Suggested buckets" strip above the inbox sections. Renders nothing without relevant pending suggestions. */
export function SuggestionStrip({ state, selected, onAccept, onDismiss }: SuggestionStripProps) {
  const [expanded, setExpanded] = useState(false);
  const entries = suggestionStripEntries(state, selected);
  if (!entries.length) return null;
  const shown = visibleEntries(entries, expanded);
  const hidden = entries.length - STRIP_CAP;
  const account = selected === "all" ? undefined : selected;
  return (
    <section className="inb-sugg" aria-label="Suggested buckets" data-testid="suggestion-strip">
      <span className="inb-sugg-label">Suggested buckets</span>
      <ul className="inb-sugg-list">
        {shown.map(({ bucket: b, reason, count, targetSourceId }) => (
          <li key={b.id} className="inb-sugg-card" data-testid={`strip-suggestion-${b.id}`}>
            <div className="inb-sugg-text">
              <strong>{b.name}</strong>
              {reason && <span className="inb-sugg-reason">{reason}</span>}
              <span className="inb-sugg-count">{count} {count === 1 ? "email" : "emails"}</span>
              <span className="inb-sugg-inbox" data-testid={`strip-inbox-${b.id}`}>{targetSourceId ? `Goes to ${inboxLabel(state, targetSourceId)}` : "No inbox yet"}</span>
            </div>
            <div className="inb-sugg-actions">
              <button type="button" className="inb-sugg-add" aria-label={`Add bucket ${b.name}`} onClick={() => onAccept?.(b.id, account)}>Add bucket</button>
              <button type="button" className="inb-sugg-dismiss" aria-label={`Dismiss ${b.name}`} onClick={() => onDismiss?.(b.id)}>Dismiss</button>
            </div>
          </li>
        ))}
      </ul>
      {hidden > 0 && <button type="button" className="inb-sugg-more" aria-expanded={expanded} onClick={() => setExpanded(e => !e)}>{expanded ? "Show less" : `+${hidden} more`}</button>}
    </section>
  );
}
