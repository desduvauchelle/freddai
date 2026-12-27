import { extractCardFields, isStatusLine } from './callbackFields';
import { quoteExcerpt } from './quote';
import { parseSystemNotice } from './systemNotice';

const REQUEST_MAX = 180;
/** What the host puts before a request that resumes a thread after a restart (`background_tasks.rs`). */
const RESUME_PREAMBLE = /^Freddai restarted while[\s\S]*?Then continue with the request below\.\s*/;
const ONLY_CONTINUE = /^(please )?(continue|go on|keep going)( where you left off)?[.!]?$/i;

/** The person's request as one quoted line, or null for a message that asks nothing new (a host notice, "continue"). */
export function requestLine(text: string): string | null {
  if (parseSystemNotice(text) || /^Delegated thread .+ finished with status /.test(text)) return null;
  const line = quoteExcerpt(text.replace(RESUME_PREAMBLE, ''), REQUEST_MAX);
  return !line || ONLY_CONTINUE.test(line) ? null : line;
}

/**
 * A finished thread's status card always opens with the request it answers. Agents write the line themselves; a card without one gets the
 * person's own words. Text without a card, or with a REQUEST (older: ASK) line, is returned unchanged.
 */
export function withCardRequest(text: string, request: string | null | undefined): string {
  if (!request || !text.includes('STATUS')) return text;
  const card = extractCardFields(text);
  if (!card.status || card.request) return text;
  const lines = text.split('\n');
  let at = -1, fenced = false;
  lines.forEach((line, i) => {
    if (/^[ \t]*(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && isStatusLine(line)) at = i;
  });
  if (at < 0) return text;
  const safe = request.replace(/[\\`*_[\]<>~|$]/g, '\\$&');
  lines.splice(at, 0, ...(at > 0 && lines[at - 1].trim() ? [''] : []), `**REQUEST:** ${safe}`, '');
  return lines.join('\n');
}
