import { useRef, useState } from "react";
import "./ProactiveReviewCards.css";

export type ReviewAction = "explore" | "create_task" | "dismiss";
export type ReviewCard = {
  id: string;
  project: string;
  project_name: string;
  noticed: string;
  fix: string;
  proof: { thread: string; message: string; at: number; quote: string };
};
export type ProactiveReview = { cards: ReviewCard[]; incomplete: string | null };
export type ActOnReview = (id: string, action: ReviewAction) => Promise<{ thread?: string }>;

const actions = [
  ["explore", "Explore"],
  ["create_task", "Create task"],
  ["dismiss", "Dismiss"],
] as const;

function Suggestion({ card, act, refresh, onOpenThread }: {
  card: ReviewCard;
  act?: ActOnReview;
  refresh: () => Promise<void>;
  onOpenThread: (id: string) => void;
}) {
  const inFlight = useRef(false);
  const [busy, setBusy] = useState<ReviewAction>();
  const [error, setError] = useState("");
  async function choose(action: ReviewAction) {
    if (!act || inFlight.current) return;
    inFlight.current = true;
    setBusy(action);
    setError("");
    try {
      const result = await act(card.id, action);
      if (result.thread) onOpenThread(result.thread);
      await refresh();
    } catch (e) {
      console.error("[proactive_review] action failed", { action, suggestion: card.id }, e);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlight.current = false;
      setBusy(undefined);
    }
  }

  const date = new Date(card.proof.at);
  return <article className="proactive-review-card" aria-label={`Suggestion for ${card.project_name}`}>
    <dl>
      <dt>Noticed</dt><dd>{card.noticed}</dd>
      <dt>Suggested fix</dt><dd>{card.fix} <strong className="proactive-review-project">{card.project_name}</strong></dd>
      <dt>Proof</dt><dd>
        <a href={`freddai://thread/${encodeURIComponent(card.proof.thread)}`} onClick={e => { e.preventDefault(); onOpenThread(card.proof.thread); }}>
          Conversation · <time dateTime={date.toISOString()}>{date.toLocaleDateString(undefined, { dateStyle: "medium" })}</time>
        </a>
        <q>{card.proof.quote}</q>
      </dd>
    </dl>
    <div className="proactive-review-actions">
      {actions.map(([action, label]) => <button type="button" key={action} disabled={!!busy || !act}
        onClick={() => void choose(action)}>{busy === action ? `${label}…` : label}</button>)}
    </div>
    {error && <p role="alert">{error}</p>}
  </article>;
}

export function ProactiveReviewCards({ review, act, refresh, onOpenThread }: {
  review?: ProactiveReview | null;
  act?: ActOnReview;
  refresh: () => Promise<void>;
  onOpenThread: (id: string) => void;
}) {
  if (!review || (!review.incomplete && !review.cards.length)) return null;
  return <section className="proactive-review" aria-label="Daily workflow review">
    <h2>Daily workflow review</h2>
    {review.incomplete && <p role="status">Review incomplete. {review.incomplete}</p>}
    {review.cards.map(card => <Suggestion key={card.id} card={card} act={act} refresh={refresh} onOpenThread={onOpenThread} />)}
  </section>;
}
