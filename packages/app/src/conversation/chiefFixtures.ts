import type { Message } from '../desktop/types';

/** Builders for Master Chief transcripts in the shapes the host really stores (see the trace of session f50cb15d). Test support only. */
export const THREAD = {
  ivey: '16ae64ea-99c4-4f65-ab49-3c22c6731b60', desk: 'ee528bf0-e646-4a59-bf12-60b50678a6e5', nav: 'f3bcfb31-b82c-4785-8fcb-e8ecf0453b9a',
  voice: '11c4d060-3a4c-4f79-894a-14d61f94e3cc', composer: '4ad5ac8f-7bd9-4994-a840-8b971cace7c1', game: 'aa4c0242-bf0a-462e-96fc-64f3d98394fe',
  audit: '23093f48-2fe0-42b7-b49d-774439f6da26',
};
export type Outcome = 'accepted' | 'not_met' | 'needs_user' | 'superseded';
/** `full`: a Claude `tool_use`; `head`: a Codex record too large to store whole (only `preview_head`); `compacted`: what the host sends after its fix
 * (`arguments{id,outcome,outcome_line,user_question}`); `stripped`: what the host sends today for a large record (no arguments at all). */
export type ReviewShape = 'full' | 'head' | 'compacted' | 'stripped';

let seq = 0;
export const nextId = (prefix: string) => `${prefix}-${++seq}`;
let clock = 1797790000000;
export const tick = () => (clock += 60_000);

export const owner = (id: string, text: string): Message => ({ id, role: 'user', origin: 'user', text, at: tick() });
export const chiefSays = (id: string, text: string): Message => ({ id, role: 'assistant', text, at: tick() });
export const heartbeat = (id: string): Message => ({ id, role: 'user', origin: 'host', at: tick(), text: 'Heartbeat (scheduled check-in, not a user message). Review open to-dos, failed or needs-review threads.' });
export const reportCheck = (id: string, thread: string): Message => ({ id, role: 'user', origin: 'host', at: tick(), text: `Report check (host notice, not a user message): "A task" (thread ${thread}) is still running 12 minutes after launch.` });

export function reviewCall(todo: string, outcome: Outcome, shape: ReviewShape, extra: { question?: string; line?: string; id?: string } = {}): Message {
  const id = extra.id ?? nextId('review');
  const args = { id: todo, outcome, outcome_line: extra.line ?? 'Done as asked.', ...(extra.question ? { user_question: extra.question } : {}), verification: [{ requirement: 'x', status: 'met', evidence: 'y' }] };
  const base = { id: nextId('msg'), role: 'tool', at: tick() };
  if (shape === 'full') return { ...base, text: JSON.stringify({ type: 'tool_use', id, name: 'mcp__freddai__freddai_review_result', input: args }, null, 2) };
  if (shape === 'head') return { ...base, text: JSON.stringify({ type: 'mcpToolCall', id, status: 'completed', preview_head: JSON.stringify({ type: 'mcpToolCall', id, server: 'freddai', tool: 'freddai_review_result', status: 'completed', arguments: args }, null, 2).slice(0, 2048), preview_tail: '…' }) };
  if (shape === 'compacted') return { ...base, text: JSON.stringify({ type: 'mcpToolCall', id, status: 'completed', server: 'freddai', tool: 'freddai_review_result', arguments: { id: todo, outcome, outcome_line: args.outcome_line, user_question: extra.question } }) };
  return { ...base, text: JSON.stringify({ type: 'mcpToolCall', id, status: 'completed', server: 'freddai', tool: 'freddai_review_result' }) };
}
/** The tool result that names the thread (how a multi-target row ties a review to one target). */
export const reviewResult = (toolUseId: string, thread: string): Message => ({
  id: nextId('result'), role: 'tool', at: tick(), text: JSON.stringify({ type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify({ ok: true, todo: { thread } }) }),
});
export const startTaskCall = (thread: string, title: string): Message => ({
  id: nextId('start'), role: 'tool', at: tick(),
  text: JSON.stringify({ type: 'mcpToolCall', tool: 'freddai_start_task', result: { structuredContent: { thread, title } } }),
});

export type Target = { thread: string; title?: string; state?: string };
export const wakeId = (thread: string) => `commander-wake-batch-${thread}:2026-12-20T19:${String(++seq).padStart(2, '0')}:10.000Z`;

/** One wake batch: the host's notice, the chief's review call (when `review`), and the chief's spoken reply, all carrying the callback. */
export function wakeRow(opts: { targets: Target[]; review?: { outcome: Outcome; shape?: ReviewShape; question?: string; todo?: string; thread?: string }[]; text: string; id?: string }): Message[] {
  const id = opts.id ?? wakeId(opts.targets[0].thread);
  const callback = { id, targets: opts.targets.map(t => ({ thread: t.thread, title: t.title ?? 'Task ' + t.thread.slice(0, 4), state: t.state ?? 'done', subject: 'Goal ' + t.thread.slice(0, 4) })) };
  const out: Message[] = [{ id: nextId('wake'), role: 'user', origin: 'host', at: tick(), text: 'Delegated notice (not a user message): these threads finished.', callback }];
  for (const r of opts.review ?? []) {
    const call = reviewCall(r.todo ?? nextId('todo'), r.outcome, r.shape ?? 'full', { question: r.question });
    out.push({ ...call, callback });
    if (r.thread) out.push({ ...reviewResult(JSON.parse(call.text).id, r.thread), callback });
  }
  out.push({ id: nextId('reply'), role: 'assistant', text: opts.text, at: tick(), callback });
  return out;
}

/**
 * A silent wake turn in the shape stored on 2026-12-21 (session f50cb15d, 21:17 to 21:23): the host notice, `reads` pages of `freddai_read_thread`, the
 * review that sends the work back and an empty reply, all carrying the callback. None of it is drawn in the Master Chief chat.
 */
export function silentWake(thread: string, reads = 100): Message[] {
  const callback = { id: wakeId(thread), targets: [{ thread, title: 'Task ' + thread.slice(0, 4), state: 'done', subject: 'Goal ' + thread.slice(0, 4) }] };
  const tool = (name: string, extra: Record<string, unknown>): Message => ({ id: nextId('msg'), role: 'tool', at: tick(), callback,
    text: JSON.stringify({ type: 'mcpToolCall', id: nextId('call'), status: 'completed', server: 'freddai', tool: name, ...extra }) });
  return [
    { id: nextId('wake'), role: 'user', origin: 'host', at: tick(), text: 'Delegated notice (not a user message): these threads finished.', callback },
    ...Array.from({ length: reads }, (_, i) => tool('freddai_read_thread', { readOnlyHint: true, arguments: { thread, offset: i * 50, limit: 50 }, page: { total: reads * 50, next_offset: (i + 1) * 50, count: 50 } })),
    tool('freddai_review_result', { arguments: { id: nextId('todo'), outcome: 'not_met', outcome_line: 'Sent back.' } }),
    tool('freddai_send_message', {}),
    { id: nextId('reply'), role: 'assistant', text: '', at: tick(), callback },
  ];
}

/** The host's own fallback after a thread's timer ran out (`report-back-<todo>-expired`). */
export const expiredFallback = (thread: string, title: string): Message => ({
  id: `report-back-${nextId('c3c1d00f')}-expired`, role: 'assistant', origin: 'host', at: tick(),
  text: `${title}: still no result after 70 minutes. I stopped checking automatically; it needs your attention.\n\nfreddai://thread/${thread}`,
  report_back: { kind: 'report_back', thread, todo: 'todo-x', mode: 'result', state: 'expired' },
});
export const finalCompletion = (thread: string, todo: string): Message => ({
  id: `report-back-${todo}-final:${++seq}`, role: 'assistant', origin: 'host', at: tick(),
  text: `Finished and checked.\n\nfreddai://thread/${thread}`,
  report_back: { kind: 'report_back', thread, todo, mode: 'result', state: 'done', review: { outcome: 'accepted', outcome_line: 'Done and checked.' } },
});
