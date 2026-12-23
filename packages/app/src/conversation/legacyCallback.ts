import type { CompletionCallback, Message, Quote } from '@freddai/shared/agent/types';
import { cleanExcerpt } from './quote';
import type { HostTargetExtras } from './callbackStatus';
import { completionThreads } from './systemNotice';
import type { TranscriptItem } from './transcript';

// A running pre-callback host can outlive the Mac window. Its stored wake is the
// authoritative thread/status boundary. Never infer a completion from assistant
// prose, a thread link, a to-do, a user-pasted notice or the latest user turn.
type Target = CompletionCallback['targets'][number] & HostTargetExtras & { requestExcerpt?: string };
export type HistoricCallback = { id: string; targets: Target[] };

function wakeExcerpt(text: string) {
  // commander_autonomy calls quote_excerpt(..., 120) on the recorded trigger.
  const chars = Array.from(cleanExcerpt(text));
  return chars.length <= 120 ? chars.join('') : chars.slice(0, 120).join('').trimEnd() + '…';
}

export function historicCallbacks(items: TranscriptItem[]) {
  const callbacks = new Map<number, HistoricCallback>();
  const requests = new Map<string, Quote | null>();
  let active: HistoricCallback | undefined;
  for (const [index, item] of items.entries()) {
    const m: Message = item.kind === 'tools' ? item.messages[0] : item.message;
    if (m.callback || m.report_back) { active = undefined; continue; }
    if (m.role === 'user') {
      active = undefined;
      if (m.origin !== 'host') {
        if (m.origin === 'user' || !m.origin) {
          const excerpt = wakeExcerpt(m.text);
          requests.set(excerpt, requests.has(excerpt) ? null : { id: m.id, author: 'user', excerpt });
        }
        continue;
      }
      const targets: Target[] = [];
      for (const { id, title, status } of completionThreads(m.text)) {
        if (!['done', 'failed', 'stopped', 'interrupted'].includes(status)) continue;
        const prefix = '- ' + title + ' (thread ' + id + '): ' + status + ' — answers the user\'s request: "';
        const line = m.text.split('\n').find(l => l.startsWith(prefix) && l.endsWith('"'));
        const requestExcerpt = line?.slice(prefix.length, -1);
        const trigger = requestExcerpt ? requests.get(requestExcerpt) ?? undefined : undefined;
        targets.push({ thread: id, title, state: status, trigger, requestExcerpt });
      }
      if (targets.length) active = { id: m.id, targets };
    }
    if (!active) continue;
    // An old report may carry the exact request id even when that message is
    // outside the loaded window. Only accept it for the corresponding wake line.
    if (m.role === 'assistant') for (const q of m.quotes ?? []) {
      if (q.author !== 'user' || !q.id) continue;
      const matching = active.targets.filter(t => t.requestExcerpt === wakeExcerpt(q.excerpt));
      if (matching.length === 1) matching[0].trigger = q;
    }
    callbacks.set(index, active);
  }
  return callbacks;
}
