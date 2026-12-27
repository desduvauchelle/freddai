import type { Message } from '../desktop/types';

type Notice = {
  tool: string; alert?: string; recovered?: boolean; key: string;
  /** The call failed (whatever happened afterwards). */
  failed?: boolean;
  /** Failed, but the agent worked around it in the same turn: no red alert. */
  quiet?: boolean;
  /** The user rejected the call: not an error. */
  declined?: boolean;
  /** One of our own tools rejected the model's arguments: a model mistake, hidden from the chat (kept in Tool activity). */
  validation?: boolean;
  /** The call was held for the owner's Yes / No. The question card and, once answered, its decision note show the state; this only labels the call in Tool activity. */
  held?: boolean;
  /** Another tool reported that it waits for an approval: said once in a neutral line while that turn is the latest one. Never an error. */
  pending?: string;
  /** The raw error text, for the validation_hidden log. */
  error?: string;
  /** The same failure (same tool, same error) already has its alert earlier in this turn: no second red line. Still `failed`, still in Tool activity. */
  repeat?: boolean;
  /** On the alert that stays: how many identical failures of this turn it stands for (2 or more). */
  repeats?: number;
};
type Event = { turn: number; kind: 'ok' | 'fail' | 'text'; key: string; notice?: Notice; general?: boolean; clean?: boolean; declined?: boolean; args?: string; readOnly?: boolean; text?: unknown; own?: boolean };
// Server-side input validation errors (current and stored wording): retrying with other arguments is the fix, not a side effect.
const VALIDATION_ERROR = /-32602|out of range|must be (an integer )?between|invalid arguments|input validation|invalid params|required parameter|unknown argument/i;
// Argument/schema errors from our own tools (crates/core mcp.rs validator and the hand-written `Missing {key}` ones).
// Only an argument name (snake_case, optionally quoted) may follow "Missing", so "Missing permission to ..." or a
// missing file/account sentence never matches. Applied to our own tools only.
export const OWN_ARGUMENT_ERROR = /\bMissing\s+"?[a-z][a-z0-9_]*"?(?:\s*,\s*"?[a-z][a-z0-9_]*"?)*\s*(?:$|[.:(])|\bUnknown argument: ?[a-z_]|\bInvalid type for [a-z_]|\b[a-z][a-z0-9_]* must contain \d|\b[a-z][a-z0-9_]* must be between \d|\bInvalid [a-z][a-z0-9_]*; allowed:/;
const OWN_TOOL = /^(?:mcp__freddai__|mcp__freddai_computer__|freddai_)/;
const DECLINED = /doesn['’]t want to proceed|tool use was rejected|user rejected|user declined|(rejected|declined|denied) by (the )?user/i;
const COMPUTER_USE = /^(?:mcp__freddai_computer__)?computer_(?:action|observe|windows|launch|open_url)$/;

/**
 * General-purpose tools are exploratory and safe to retry: Claude's built-in tools (Bash, Read, Edit, Write, Grep, Glob,
 * WebFetch, Agent...), unknown or miscased names, harness input-validation errors, Codex commandExecution/fileChange,
 * non-MCP ACP calls, and the computer-use tools. Everything MCP (freddai_*, mail, CRM, boards...) can have side effects.
 */
function isGeneralPurposeTool(raw: string, v: { type?: unknown; server?: unknown; title?: unknown }, text: unknown) {
  if (COMPUTER_USE.test(raw)) return true;
  if (typeof text === 'string' && /InputValidationError|tool_use_error|No such tool available/i.test(text)) return true;
  if (v.type === 'commandExecution' || v.type === 'fileChange') return true;
  const title = typeof v.title === 'string' ? v.title : '';
  return !(raw.startsWith('mcp__') || raw.startsWith('freddai_') || v.type === 'mcpToolCall' || v.server || /^mcp__|freddai_/.test(title));
}
export type Notices = Map<string, Notice>;
type Range = { start: number; end: number };
type Retry = Range & { notice: Notice; pages: Range[] };

function cover(retry: Retry, page: Range, total: number) {
  retry.pages.push(page);
  let cursor = retry.start;
  for (const part of retry.pages.sort((a, b) => a.start - b.start)) {
    if (part.start > cursor) break;
    cursor = Math.max(cursor, part.end);
  }
  if (cursor > retry.start && cursor >= Math.min(retry.end, total)) {
    retry.notice.alert = undefined;
    retry.notice.recovered = true;
  }
}

export function plainFailure(tool: string, raw: unknown) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (tool === 'freddai_read_thread' && /limit.*(out of range|must be (an integer )?between)/i.test(text)) return 'I couldn’t read the requested messages in one page. The limit is 50 messages per page.';
  if (/approval required|requires approval/i.test(text)) return 'This step needs your approval before it can continue.';
  if (/sign in|sign-in|unauthenticated/i.test(text)) return 'Sign in again to continue this step.';
  if (/permission denied|access denied|forbidden/i.test(text)) return 'I couldn’t complete this step. Check access permissions.';
  if (/max_results.*(out of range|must be (an integer )?between)/i.test(text)) return 'I couldn’t search mail. Request between 1 and 50 results per page.';
  if (tool === 'freddai_read_thread') return 'I couldn’t read the requested thread. Check the thread and try again.';
  if (/^([A-Z][a-z]+ |I |[A-Z][a-z]+’)/.test(text) && text.length <= 180 && !/[\n{}`]|mcp|tool call|error:|stack trace|exit code|exception|https?:/i.test(text)) return text;
  const label = /^freddai_[a-z_]{1,60}$/.test(tool) ? tool.slice(8).replaceAll('_', ' ') : '';
  return label ? `I couldn’t complete “${label}”. See Tool activity for details.` : 'I couldn’t complete a step. See Tool activity for details.';
}

// Work on the loaded transcript, not just adjacent calls. Commentary can split a retry.
// A failure is quiet (no red alert, marked "Failed, then recovered") when, later in the same turn, the same tool
// succeeds (for MCP tools only if read-only, a validation error, or the retry used identical arguments), or, for general-purpose tools only, any other tool succeeds or the agent writes text; it is also quiet
// while the turn is still running and nothing came after it. A user decline is never an error. MCP and other
// side-effecting tools (mail, CRM, boards) are excluded from the "any later success or text" rule: a failed send
// followed by a cheerful answer must stay visible. Partial pages and fallbacks never count as recovery.
export function toolNotices(messages: readonly Message[], { running = false }: { running?: boolean } = {}): Notices {
  const notices: Notices = new Map();
  const events: Event[] = [];
  const waits: { turn: number; notice: Notice }[] = [];
  let turn = 0;
  const reads = new Map<string, Retry[]>();
  const exact = new Map<string, Notice[]>();
  const calls = new Map<string, string>();
  const inputs = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role === 'user') { reads.clear(); calls.clear(); inputs.clear(); exact.clear(); turn++; }
    if (m.role === 'assistant' && m.text.trim()) events.push({ turn, kind: 'text', key: '' });
    if (m.role !== 'tool' || !m.text.trimStart().startsWith('{')) continue;
    let v;
    try { v = JSON.parse(m.text); } catch { continue; }
    if (v.type === 'tool_use') { calls.set(v.id, v.name); inputs.set(v.id, v.input); continue; }
    const name = v.tool ?? calls.get(v.tool_use_id) ?? v.name;
    const raw = typeof name === 'string' ? name : '';
    const tool = raw.split('__').pop()!;
    const given = v.arguments ?? inputs.get(v.tool_use_id);
    const argKey = given === undefined ? undefined : JSON.stringify([v.server, given]);
    const callKey = tool || (typeof v.type === 'string' && v.type !== 'tool_result' ? v.type : '');
    // A command exit status alone can mean an empty grep. Keep probes in activity.
    if (v.type === 'commandExecution' && !v.error) {
      if (v.status !== 'failed') events.push({ turn, kind: 'ok', key: callKey });
      continue;
    }
    let data = v.result?.structuredContent ?? v.structuredContent;
    const content = v.result?.content ?? v.content;
    const payload = Array.isArray(content) ? content[0]?.text : content;
    if (!data && typeof payload === 'string' && payload.startsWith('{') && (v.type === 'mcpToolCall' || tool.startsWith('freddai_'))) {
      try { data = JSON.parse(payload); } catch { /* unstructured result */ }
    }
    data ??= v;
    const failed = v.status === 'failed' || v.is_error === true || v.isError === true || v.result?.isError === true || data?.ok === false || v.ok === false;
    const body = v.pageLimitError ? 'limit is out of range' : v.argumentError ? 'Invalid arguments' : v.error?.message ?? v.error ?? v.result?.content ?? v.content ?? data?.error;
    const text = Array.isArray(body) ? body.find(part => typeof part?.text === 'string')?.text : body;
    const flags = [v, v.result, data];
    const warnings = [];
    if (flags.some(x => x?.fallback || x?.fallback_used)) warnings.push('A backup method was used. Check the result before relying on it.');
    if (flags.some(x => x?.partial || x?.partial_result)) warnings.push('Only part of the result is available.');
    // Waiting for a Yes / No is normal, not a problem, and this stored result never changes once it is answered: the live proposal says what is pending.
    const held = !failed && flags.some(x => x?.held === true);
    const asks = !held && flags.some(x => x?.needs_approval || x?.requires_approval);
    if (flags.some(x => x?.requires_action || x?.action_required)) warnings.push('Your action is needed to continue. See Tool activity for details.');
    // On its own it is a neutral line; next to a failure or a real warning it is part of that alert.
    const waiting = asks && !failed && !warnings.length;
    if (asks && !waiting) warnings.push('This step is waiting for approval.');
    const notice: Notice = { tool, key: v.tool_use_id ?? v.toolCallId ?? m.id };
    if (held) notice.held = true;
    if (waiting) { notice.pending = 'This step is waiting for approval.'; waits.push({ turn, notice }); }
    if (failed || warnings.length || held || waiting) {
      notice.alert = [failed && plainFailure(tool, text), ...warnings].filter(Boolean).join(' ') || undefined;
      notices.set(m.id, notice);
    }
    if (failed) {
      notice.failed = true;
      const declined = typeof text === 'string' && DECLINED.test(text);
      events.push({ turn, kind: 'fail', key: callKey, args: argKey, readOnly: v.readOnlyHint === true, text, notice, declined, clean: !warnings.length, own: OWN_TOOL.test(raw), general: isGeneralPurposeTool(raw, v, text) });
    } else if (!warnings.length && !waiting) events.push({ turn, kind: 'ok', key: callKey, args: argKey });
    const args = v.arguments;
    // Only exact, read-only retries can discharge a transient error. Never
    // infer that a write was safe to repeat or that a fallback was equivalent.
    if (v.readOnlyHint === true && tool && args && !warnings.length && !waiting && tool !== 'freddai_read_thread') {
      const identity = JSON.stringify([m.callback?.id, v.server, tool, args]);
      if (failed && typeof text === 'string' && /timed out|timeout|temporarily unavailable|connection reset/i.test(text)) {
        exact.set(identity, [...(exact.get(identity) ?? []), notice]);
      } else if (!failed && v.status === 'completed' && v.result && !v.error) {
        for (const prior of exact.get(identity) ?? []) {
          prior.alert = undefined;
          prior.recovered = true;
        }
        exact.delete(identity);
      }
    }
    if (tool !== 'freddai_read_thread' || v.server !== 'freddai' || typeof args?.thread !== 'string' || !args.thread || warnings.length) continue;
    const key = JSON.stringify([m.callback?.id, args.thread]);
    const start = args.offset ?? 0;
    const limit = args.limit ?? 20;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 1) continue;
    const pending = reads.get(key) ?? [];
    if (failed) {
      if (typeof text !== 'string' || !/limit is out of range|limit must be (an integer )?between|timed out|temporarily unavailable|connection reset/i.test(text)) continue;
    } else {
      const page = data.messages ?? v.page;
      if (v.status !== 'completed' || v.error || !Number.isSafeInteger(page?.total) || (data.id && data !== v && data.id !== args.thread)) continue;
      const end = page.items?.length != null ? start + page.items.length :
        page.count != null ? start + page.count : page.next_offset ?? page.total;
      if (!Number.isSafeInteger(end) || end <= start || end > start + limit || end > page.total) continue;
      for (const retry of pending) if (!retry.notice.recovered) cover(retry, { start, end }, page.total);
      if (limit <= 50 || end >= Math.min(start + limit, page.total)) continue;
      notice.alert = 'Only part of the requested thread was read. More messages are available.';
      notices.set(m.id, notice);
      pending.push({ start, end: start + limit, notice, pages: [{ start, end }] });
      reads.set(key, pending);
      continue;
    }
    pending.push({ start, end: start + limit, notice, pages: [] });
    reads.set(key, pending);
  }
  for (const wait of waits) if (wait.turn !== turn) wait.notice.pending = undefined;
  events.forEach((event, i) => {
    const { notice } = event;
    if (event.kind !== 'fail' || !notice?.alert) return;
    if (event.declined) { notice.alert = undefined; notice.declined = true; return; }
    if (event.clean && event.own && typeof event.text === 'string' && OWN_ARGUMENT_ERROR.test(event.text)) {
      notice.alert = undefined; notice.quiet = true; notice.validation = true; notice.error = event.text;
      return;
    }
    const later: Event[] = [];
    for (let j = i + 1; j < events.length && events[j].turn === event.turn; j++) later.push(events[j]);
    if (!event.clean) return;
    // MCP tools can have side effects: a later success of the same tool only clears the failure when it was read-only,
    // a validation error (fixed by other arguments), or the successful call had identical arguments.
    const retried = (e: Event) => e.kind === 'ok' && e.key === event.key && (event.general || event.readOnly
      || (typeof event.text === 'string' && VALIDATION_ERROR.test(event.text)) || (event.args !== undefined && e.args === event.args));
    const sameTool = !!event.key && later.some(retried);
    const worked = event.general && (later.some(e => e.kind !== 'fail') || (running && event.turn === turn && !later.length));
    if (sameTool || worked) { notice.alert = undefined; notice.quiet = true; }
  });
  // One red line per distinct failure of a turn: the same tool failing again with the same error adds nothing the
  // owner can act on. Each call stays marked Failed in Tool activity with its own details.
  const shown = new Map<string, { notice: Notice; alert: string }>();
  for (const event of events) {
    const { notice } = event;
    if (event.kind !== 'fail' || !notice?.alert || !event.clean) continue;
    const id = JSON.stringify([event.turn, event.key, notice.alert, typeof event.text === 'string' ? event.text : null]);
    const first = shown.get(id);
    if (!first) { shown.set(id, { notice, alert: notice.alert }); continue; }
    first.notice.repeats = (first.notice.repeats ?? 1) + 1;
    first.notice.alert = `${first.alert} This happened ${first.notice.repeats} times.`;
    notice.alert = undefined;
    notice.repeat = true;
  }
  return notices;
}
