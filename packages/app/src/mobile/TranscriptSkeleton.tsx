import type { CompanionThread } from './companion';
import './transcript-skeleton.css';

/**
 * What the transcript area shows while a thread's messages are on their way. It has the transcript's own structure and fills the visible area, so the
 * activity strip below it already sits where it will stay and nothing jumps when the real rows arrive. The host's row summary (the last reply) shows at once when known.
 */
export function TranscriptSkeleton({ summary }: { summary?: CompanionThread['summary'] | null }) {
  const last = summary?.last_assistant_text?.trim();
  return <div className="transcript-skeleton" data-testid="transcript-skeleton">
    <div className="transcript-skeleton-rows" aria-hidden="true">
      <i data-side="user" /><i data-side="assistant" /><i data-side="assistant" data-short="" />
      {last ? <p className="transcript-skeleton-summary">{last}</p> : <i data-side="assistant" />}
    </div>
    <p className="companion-transcript-loading" role="status" aria-busy="true">Loading conversation…</p>
  </div>;
}
