import { useCallback, useState } from 'react';
import type { Message } from '../desktop/types';
import type { Quote } from '@freddai/shared/agent/types';

export type { Quote };
export const QUOTE_EXCERPT_MAX = 280;

/** Roles a person can quote. Tool activity, reasoning and notices are not conversation. */
export const isQuotableRole = (role: string) => role === 'user' || role === 'assistant';

/** Plain text of a message for an excerpt: markdown markers dropped, whitespace collapsed, capped with an ellipsis. */
export function quoteExcerpt(text: string, max = QUOTE_EXCERPT_MAX): string {
  const plain = text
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
