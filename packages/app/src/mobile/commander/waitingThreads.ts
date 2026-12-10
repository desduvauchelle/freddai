import type { WaitingThread } from '../../desktop/commander/describeWaiting';
import type { CompanionThread } from '../companion';

/**
 * The slice of each companion thread the Needs you card explains. The host's row `summary` (including the assistant digest, parsed once in Rust)
 * is used as sent. An older host sends none: fall back to the plain last assistant text of any loaded messages, with no digest.
 */
export function toWaitingThreads(threads: readonly CompanionThread[] | readonly { id: string; title: string; status: string }[]): WaitingThread[] {
  return threads.map(t => {
    const full = t as Partial<CompanionThread>;
    const messages = full.messages ?? [];
    const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant' && m.text?.trim());
    const firstUser = messages.find(m => m.role === 'user' && m.text?.trim());
    const summary = full.summary ?? (lastAssistant || firstUser ? {
      first_user_text: firstUser?.text ?? null, last_assistant_text: lastAssistant?.text ?? null, last_message_at: messages[messages.length - 1]?.at ?? null,
    } : null);
    return { id: t.id, title: t.title, status: t.status, error: full.error ?? null, updated: (t as { updated?: number }).updated, summary };
  });
}
