import { useCallback, useState } from 'react';
import type { Message } from '../desktop/types';
import type { Quote } from '@freddai/shared/agent/types';
import { stripVoiceCall } from './voiceCallMarkup';

export type { Quote };
export const QUOTE_EXCERPT_MAX = 280;

/** Roles a person can quote. Tool activity, reasoning and notices are not conversation. */
export const isQuotableRole = (role: string) => role === 'user' || role === 'assistant';

/** Plain text of a message for an excerpt: markdown markers dropped, whitespace collapsed, capped with an ellipsis. */
export function quoteExcerpt(text: string, max = QUOTE_EXCERPT_MAX): string {
  const plain = stripVoiceCall(text).text
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__|`|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(plain);
  return chars.length <= max ? plain : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

export const buildQuote = (message: Pick<Message, 'id' | 'role' | 'text'>): Quote => ({ id: message.id, author: message.role, excerpt: quoteExcerpt(message.text) });

/** What the transcript shows of a stored excerpt: the voice-call instruction block (complete, unterminated or cut) removed, whitespace collapsed. */
export const cleanExcerpt = (excerpt: string): string => stripVoiceCall(excerpt).text.replace(/\s+/g, ' ').trim();

/** The host's answer for one message: its full text (voice-call block stripped), or `found: false` when the thread exists but the message does not. */
export type OriginalMessage = { found: true; id?: string; role?: string; author?: string; text: string; at?: number | string } | { found: false };
export type FetchOriginal = (id: string) => Promise<OriginalMessage>;

/**
 * The single quote a reply shows. Each stored excerpt is sanitised and empty ones dropped (a stale voice-call quote can be nothing but
 * instructions); only the LAST remaining one is kept, because the newest quote is the one the reply is about. It is hidden when it points at
 * the nearest preceding user message and (for replies outside Master Chief) no assistant text lies between them (tool rows do not count): then the original is directly above the reply.
 * `preceding` is the transcript before `message`, oldest first (only the nearest user message and what follows it matter).
 */
export function replyQuote(message: { quotes?: readonly Quote[] }, preceding: readonly (Pick<Message, 'id' | 'role'> & { text?: string })[] = [], masterChiefReply = false): Quote | null {
  const kept = (message.quotes ?? []).map(q => ({ ...q, excerpt: cleanExcerpt(q.excerpt) })).filter(q => q.excerpt);
  const quote = kept[kept.length - 1];
  if (!quote) return null;
  let at = -1;
  for (let i = preceding.length - 1; i >= 0; i--) if (preceding[i].role === 'user') { at = i; break; }
  if (at < 0 || preceding[at].id !== quote.id) return quote;
  if (masterChiefReply) return null;
  const answered = preceding.slice(at + 1).some(m => m.role === 'assistant' && !!(m as { text?: string }).text?.trim());
  return answered ? quote : null;
}

/** "You" for the person; the agent's display name when the transcript knows it. */
export const quoteAuthorLabel = (author: string, agentName?: string) => author === 'user' ? 'You' : agentName?.trim() || 'Assistant';

/** Pending quote per thread (like drafts). `restore` puts a quote back after a rejected send unless the person already picked another. */
export function useQuoteDrafts() {
  const [quotes, setQuotes] = useState<Record<string, Quote>>({});
  const set = useCallback((key: string, quote: Quote) => setQuotes(old => ({ ...old, [key]: quote })), []);
  const clear = useCallback((key: string) => setQuotes(old => { if (!(key in old)) return old; const { [key]: _gone, ...rest } = old; return rest; }), []);
  const restore = useCallback((key: string, quote: Quote) => setQuotes(old => key in old ? old : { ...old, [key]: quote }), []);
  return { quotes, set, clear, restore };
}
