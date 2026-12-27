import type { Message } from '../desktop/types';

export type StartedTask = { key: string; threadId?: string; projectId?: string; error?: string; held?: boolean; title?: string; /** The host's first try did not start and its own retry did: the reason of the first. */ retried?: string; /** The call's own `request_id`, when it carried one. */ requestId?: string; /** What was asked for (project and prompt), whoever was to run it: the same on a retry with another agent or a new request id. */ launch?: string };

const TOOL = /(^|__)freddai_start_task$/;
const record = (v: unknown): Record<string, unknown> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** Unwraps the Freddai MCP result from any provider envelope: structuredContent, content text blocks, ACP content wrappers or a bare payload. */
function payloadOf(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 4 || value == null) return undefined;
  if (typeof value === 'string') return payloadOf(parse(value), depth + 1);
  if (Array.isArray(value)) {
    for (const item of value) { const found = payloadOf(item, depth + 1); if (found) return found; }
    return undefined;
  }
  const obj = record(value);
  if (!obj) return undefined;
  if (record(obj.structuredContent)) return record(obj.structuredContent);
  if ('thread' in obj || 'thread_id' in obj || 'ok' in obj || 'held' in obj || 'error' in obj) return obj;
  for (const key of ['content', 'text', 'rawOutput', 'result', 'output']) { const found = payloadOf(obj[key], depth + 1); if (found) return found; }
  return undefined;
}

/** Identifies the launch a call asked for by its target and wording only, so a retry that changes the agent, the account or the request id is still the same launch. */
function asked(args: unknown): Pick<StartedTask, 'requestId' | 'launch'> {
  const a = record(typeof args === 'string' ? parse(args) : args);
  if (!a) return {};
  const prompt = typeof a.prompt === 'string' ? a.prompt.replace(/\s+/g, ' ').trim() : '';
  const requestId = typeof a.request_id === 'string' && a.request_id.trim() ? a.request_id.trim() : undefined;
  return { ...(requestId ? { requestId } : {}), ...(prompt ? { launch: JSON.stringify([typeof a.project === 'string' ? a.project : '', prompt]) } : {}) };
}

function outcome(key: string, raw: unknown, isError: boolean, args?: unknown): StartedTask | undefined {
  const found = settled(key, raw, isError);
  return found && { ...found, ...asked(args) };
}

function settled(key: string, raw: unknown, isError: boolean): StartedTask | undefined {
  const p = payloadOf(raw);
  if (p) {
    const thread = typeof p.thread === 'string' ? p.thread : typeof p.thread_id === 'string' ? p.thread_id : undefined;
    const title = typeof p.title === 'string' ? p.title : undefined;
    const projectId = typeof p.project === 'string' ? p.project : undefined;
    const reason = record(p.retry)?.reason;
    if (thread && p.ok !== false) return { key, threadId: thread, title, ...(projectId ? { projectId } : {}), ...(typeof reason === 'string' && reason ? { retried: reason } : {}) };
    if (p.held === true) return { key, held: true };
    if (p.ok === false || p.error) return { key, error: typeof p.error === 'string' ? p.error : 'Task failed to start' };
  }
  if (isError) {
    const text = typeof raw === 'string' ? raw : record(Array.isArray(raw) ? raw[0] : raw)?.text;
    return { key, error: typeof text === 'string' && text ? text.slice(0, 200) : 'Task failed to start' };
  }
  return undefined;
}

/**
 * Finds `freddai_start_task` calls in a tool group and pairs each with its outcome.
 * Claude records the call and its result as separate messages (paired by tool_use id); Codex and ACP carry both in one.
 * Calls without a parseable result yet (still running, or elided output) produce nothing.
 */
export function parseStartedTasks(messages: readonly Message[]): StartedTask[] {
  const calls: string[] = [];
  const inputs = new Map<string, unknown>();
  const results = new Map<string, { content: unknown; isError: boolean }>();
  const done: StartedTask[] = [];
  for (const m of messages) {
    if (m.toolTextBytes != null) continue;
    if (!m.text.includes('freddai_start_task') && !m.text.includes('tool_result')) continue;
    const obj = record(parse(m.text));
    if (!obj) continue;
    if (obj.type === 'tool_use' && typeof obj.name === 'string' && TOOL.test(obj.name) && typeof obj.id === 'string') { calls.push(obj.id); inputs.set(obj.id, obj.input); }
    else if (obj.type === 'tool_result' && typeof obj.tool_use_id === 'string') results.set(obj.tool_use_id, { content: obj.content, isError: obj.is_error === true });
    else if (obj.type === 'mcpToolCall' && typeof obj.tool === 'string' && TOOL.test(obj.tool)) {
      const found = outcome(m.id, obj.result ?? obj.error, obj.status === 'failed' || (obj.result == null && obj.error != null), obj.arguments);
      if (found) done.push(found);
    } else if (typeof obj.toolCallId === 'string' && [obj.title, obj.name, obj.kind].some(v => typeof v === 'string' && v.includes('freddai_start_task'))) {
      const found = outcome(obj.toolCallId, obj.rawOutput ?? obj.content, obj.status === 'failed', obj.rawInput ?? obj.input ?? obj.arguments);
      if (found) done.push(found);
    }
  }
  const claude = calls.flatMap(id => { const r = results.get(id); const found = r && outcome(id, r.content, r.isError, inputs.get(id)); return found ? [found] : []; });
  return [...claude, ...done];
}

const TRIED_TWICE = /\s*\(Freddai tried twice; nothing is running\)\s*$/;
/** Why a task did not start, in words for the person reading the chat. The raw error stays in Tool activity. */
export function startReason(error: string): string {
  const twice = TRIED_TWICE.test(error);
  const text = error.replace(TRIED_TWICE, '').trim();
  const reason = /cannot delegate a task to itself|no project was chosen/i.test(text) ? 'No project was chosen for this task.'
    : /same task already started as thread/i.test(text) ? 'This task was already started, so it was not started again.'
    : /already used with different arguments|already uses this request_id/i.test(text) ? 'This start was mistaken for an earlier one.'
    : /no known result|may still be running/i.test(text) ? 'An earlier try may still be running, so it was not started again.'
    : /returned no thread id/i.test(text) ? 'Freddai got no confirmation that the task started.'
    : /project not found/i.test(text) ? 'The chosen project no longer exists.'
    : /account no longer exists|agent is unavailable|account was removed|unknown account|no such account|account not found/i.test(text) ? 'The chosen agent is not available.'
    : /mcp|tool call|request_id|[{}\n]|error:|exception|os error/i.test(text) ? 'Something went wrong while starting it. See Tool activity for details.'
    : text;
  return twice ? `${reason.replace(/[.\s]*$/, '.')} Freddai tried twice.` : reason;
}

export type RecoveredStarts = { /** Failed attempts that a start of the same launch made good: no card of their own. */ superseded: ReadonlySet<string>; /** Per started task, the attempts that did not start before it, oldest first. */ attempts: ReadonlyMap<string, readonly StartedTask[]> };

const NO_RECOVERED: RecoveredStarts = { superseded: new Set(), attempts: new Map() };

/**
 * One launch, one card. A `freddai_start_task` call that did not start is the same launch as a later call that did
 * when both carry the same `request_id`, or ask for the same prompt in the same project (a retry with another agent or
 * a new request id). Those attempts lose their own card and are listed under the task that started.
 * A refusal of a duplicate request id that arrives after the start (two retries at the same moment) joins it too.
 * Different prompts are different launches: a failure with no later start of its own keeps its card.
 * Works on the whole loaded transcript, because the agent's commentary splits the retries into separate tool groups.
 */
export function recoveredStarts(messages: readonly Message[]): RecoveredStarts {
  if (!messages.some(m => m.toolTextBytes == null && m.text.includes('freddai_start_task'))) return NO_RECOVERED;
  const superseded = new Set<string>();
  const attempts = new Map<string, StartedTask[]>();
  // Message order, not parse order: Claude pairs call and result while Codex and ACP carry both in one message.
  const order = new Map<string, number>();
  messages.forEach((m, i) => { if (m.toolTextBytes == null && m.text.includes('freddai_start_task')) { const o = record(parse(m.text)); const id = o && (o.type === 'tool_use' ? o.id : o.type === 'mcpToolCall' ? m.id : o.toolCallId); if (typeof id === 'string' && !order.has(id)) order.set(id, i); } });
  const tasks = parseStartedTasks(messages).sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
  tasks.forEach((failed, at) => {
    if (!failed.error || failed.threadId || failed.held) return;
    const later = tasks.find((t, i) => i > at && t.threadId && !t.error && ((failed.requestId && t.requestId === failed.requestId) || (failed.launch && t.launch === failed.launch)));
    const started = later ?? (failed.requestId ? tasks.find((t, i) => i < at && t.threadId && !t.error && t.requestId === failed.requestId) : undefined);
    if (!started) return;
    superseded.add(failed.key);
    attempts.set(started.key, [...(attempts.get(started.key) ?? []), failed]);
  });
  return superseded.size ? { superseded, attempts } : NO_RECOVERED;
}
