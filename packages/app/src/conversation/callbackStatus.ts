import type { TranscriptItem } from './transcript';

/** The host's snapshot of the worker thread's final thread card, taken at wake time (absent on old messages). */
export type HostCard = { status?: string | null; tldr?: string | null; decide?: string | null; you_check?: string | null; proof?: string | null };
/** Extra per-target fields the host adds to a callback; both are absent on old messages. */
export type HostTargetExtras = { subject?: string | null; card?: HostCard | null };

export type Tone = 'success' | 'check' | 'decision' | 'danger' | 'warning' | 'info' | 'neutral';
export type StatusKey = 'failed' | 'overdue' | 'interrupted' | 'stopped' | 'waiting' | 'blocked' | 'unavailable' | 'update'
  | 'sent_back' | 'handed_over' | 'decision' | 'check' | 'research' | 'completed' | 'done_unreviewed' | 'finished';
export type CardStatus = { key: StatusKey; label: string; tone: Tone };
export type Review = { outcome: 'accepted' | 'not_met' | 'needs_user' | 'superseded'; outcomeLine?: string; userQuestion?: string };

const norm = (s?: string | null) => (s ?? '').replace(/\s+/g, ' ').trim().toUpperCase();

const STATE: Record<string, CardStatus> = {
  failed: { key: 'failed', label: 'Failed', tone: 'danger' },
  expired: { key: 'overdue', label: 'Overdue', tone: 'warning' },
  interrupted: { key: 'interrupted', label: 'Interrupted', tone: 'neutral' },
  stopped: { key: 'stopped', label: 'Stopped', tone: 'neutral' },
  waiting: { key: 'waiting', label: 'Waiting', tone: 'neutral' },
  blocked: { key: 'blocked', label: 'Blocked', tone: 'danger' },
  missing: { key: 'unavailable', label: 'Unavailable', tone: 'neutral' },
};
const BLOCKED: CardStatus = { key: 'blocked', label: 'Blocked', tone: 'danger' };
const DECISION: CardStatus = { key: 'decision', label: 'Decision needed', tone: 'decision' };
const CHECK: CardStatus = { key: 'check', label: 'Needs your check', tone: 'check' };

/**
 * The status shown on a delegated-work card. First match wins:
 * 1 thread state other than done; 2 review not_met, or superseded (the work moved to another thread: its stop card is not the owner's
 * problem, so this wins over a BLOCKED card); 3 the reply's STATUS line (else the host's card snapshot)
 * BLOCKED / DECISION NEEDED / NEEDS YOUR CHECK; 4 review needs_user; 5 RESEARCH ONLY; 6 review accepted
 * ("Completed", the only way to get it); 7 DONE without a review; 8 anything else.
 */
export function cardStatus({ state, cardStatus: snapshot, replyStatus, review }: {
  state: string; cardStatus?: string | null; replyStatus?: string | null; review?: Review | null;
}): CardStatus {
  if (state !== 'done') return STATE[state] ?? { key: 'update', label: 'Update', tone: 'neutral' };
  if (review?.outcome === 'not_met') return { key: 'sent_back', label: 'Sent back', tone: 'warning' };
  if (review?.outcome === 'superseded') return { key: 'handed_over', label: 'Handed over', tone: 'neutral' };
  const s = norm(replyStatus) || norm(snapshot);
  if (s === 'BLOCKED') return BLOCKED;
  if (s === 'DECISION NEEDED') return DECISION;
  if (s === 'NEEDS YOUR CHECK') return CHECK;
  // A needs_user review always carries the question for the user; without one it is a check.
  if (review?.outcome === 'needs_user') return review.userQuestion ? DECISION : CHECK;
  if (s === 'RESEARCH ONLY') return { key: 'research', label: 'Research only', tone: 'info' };
  if (review?.outcome === 'accepted') return { key: 'completed', label: 'Completed', tone: 'success' };
  if (s === 'DONE') return { key: 'done_unreviewed', label: 'Done, not reviewed', tone: 'neutral' };
  return { key: 'finished', label: 'Finished', tone: 'neutral' };
}

const REVIEW_TOOL = /(?:^|__)freddai_review_result$/;
const OUTCOMES = ['accepted', 'not_met', 'needs_user', 'superseded'];
/** A stored tool result the host refused (`ok:false`, or an error result), also when the JSON sits escaped inside a string. */
const REFUSED = /\\?"ok\\?"\s*:\s*false|\\?"is_?[eE]rror\\?"\s*:\s*true/;
const text = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const STR = '"((?:[^"\\\\]|\\\\.)*)"';
const grab = (src: string, key: string) => {
  const m = new RegExp('"' + key + '"\\s*:\\s*' + STR).exec(src);
  if (!m) return undefined;
  try { return JSON.parse('"' + m[1] + '"') as string; } catch { return m[1]; }
};
const warned = new Set<string>();

export type ParsedReview = { toolUseId?: string; todoId?: string; review: Review; /** The record also holds the tool result (Codex `mcpToolCall`). */ selfContained: boolean };

// Some Codex records hold `arguments` as a Python-style dict string ({'id': '…', 'outcome': 'accepted', …}), often cut off.
const repr = (src: string, key: string) => {
  const m = new RegExp(`['"]${key}['"]\\s*:\\s*(?:'((?:[^'\\\\]|\\\\.)*)'|"((?:[^"\\\\]|\\\\.)*)")`).exec(src);
  return m ? (m[1] ?? m[2]).replace(/\\(['"\\])/g, '$1') : undefined;
};

function fromArgs(args: unknown): { todoId?: string; review: Review } | null {
  if (typeof args === 'string') {
    const raw = args;
    try { args = JSON.parse(raw); } catch {
      const outcome = repr(raw, 'outcome');
      if (!outcome || !OUTCOMES.includes(outcome)) return null;
      return { todoId: text(repr(raw, 'id')), review: { outcome: outcome as Review['outcome'], outcomeLine: text(repr(raw, 'outcome_line')), userQuestion: text(repr(raw, 'user_question')) } };
    }
  }
  if (!args || typeof args !== 'object') return null;
  const a = args as Record<string, unknown>;
  if (typeof a.outcome !== 'string' || !OUTCOMES.includes(a.outcome)) return null;
  return { todoId: text(a.id), review: { outcome: a.outcome as Review['outcome'], outcomeLine: text(a.outcome_line), userQuestion: text(a.user_question) } };
}

/**
 * A `freddai_review_result` call from one stored tool record, or null for anything else. Stored shapes:
 * Claude `{type:'tool_use', id, name:'mcp__freddai__freddai_review_result', input}`; Codex `{type:'mcpToolCall', tool:'freddai_review_result', preview_head}`
 * where `preview_head` is the pretty-printed (possibly truncated) call incl. `"arguments": {…}`; a `tool_use` too large to store has only `preview_head`
 * with `"input": {…}`; function-call records may carry `arguments` as a JSON string. A record that names the tool but whose outcome cannot be
 * read is reported once per message id with `chief.review_call_unparsed`.
 */
export function parseReviewCall(raw: string, messageId?: string): ParsedReview | null {
  if (!raw.includes('review_result')) return null;
  let call: unknown;
  try { call = JSON.parse(raw); } catch { return null; }
  if (!call || typeof call !== 'object') return null;
  const c = call as Record<string, unknown>;
  let name = typeof c.name === 'string' ? c.name : typeof c.tool === 'string' ? c.tool : '';
  // A large stored record keeps only `preview_head`: the pretty-printed call, whose first lines name the tool (before its arguments).
  if (!name && typeof c.preview_head === 'string') {
    const head = c.preview_head, args = head.search(/"(?:arguments|input|args)"\s*:/);
    name = /"(?:tool|name)"\s*:\s*"([^"]+)"/.exec(args >= 0 ? head.slice(0, args) : head.slice(0, 400))?.[1] ?? '';
  }
  if (!REVIEW_TOOL.test(name)) return null;
  const selfContained = c.type === 'mcpToolCall';
  const toolUseId = typeof c.id === 'string' ? c.id : undefined;
  let parsed = fromArgs(c.input ?? c.arguments ?? c.args);
  if (!parsed && typeof c.preview_head === 'string') {
    const head = c.preview_head;
    try { const h = JSON.parse(head) as Record<string, unknown>; parsed = fromArgs(h.arguments ?? h.input ?? h.args); } catch { /* truncated: read the fields directly */ }
    // Read from the arguments object on, so the call's own `id` is not mistaken for the to-do id.
    const at = head.search(/"(?:arguments|input|args)"\s*:/);
    const src = at >= 0 ? head.slice(at) : head;
    const outcome = grab(src, 'outcome');
    if (!parsed && outcome && OUTCOMES.includes(outcome))
      parsed = { todoId: grab(src, 'id'), review: { outcome: outcome as Review['outcome'], outcomeLine: text(grab(src, 'outcome_line')), userQuestion: text(grab(src, 'user_question')) } };
  }
  if (!parsed) {
    const key = messageId ?? toolUseId ?? raw.slice(0, 120);
    if (!warned.has(key)) { warned.add(key); console.warn('chief.review_call_unparsed', { message: messageId ?? toolUseId, name, keys: Object.keys(c), head: raw.slice(0, 300) }); }
    return null;
  }
  return { toolUseId, todoId: parsed.todoId, review: parsed.review, selfContained };
}

/**
 * The review verdict for each target of a card row, read from the chief's `freddai_review_result` calls among the row's tool items.
 * The call's `id` is the to-do id, not a thread, so with several targets a call is matched through its tool result, which echoes the
 * to-do (and its `thread`); a call that cannot be tied to exactly one target is left out. With one target the last call wins.
 */
export function rowReviews(items: readonly TranscriptItem[], indices: readonly number[], threads: readonly string[]): (Review | undefined)[] {
  const calls: { toolUseId?: string; review: Review; own?: string }[] = [];
  const results = new Map<string, string>();
  for (const i of indices) {
    const item = items[i];
    if (item?.kind !== 'tools') continue;
    for (const m of item.messages) {
      const call = parseReviewCall(m.text, m.id);
      if (call) { calls.push({ toolUseId: call.toolUseId, review: call.review, own: call.selfContained ? m.text : undefined }); continue; }
      if (m.text.includes('tool_result')) {
        try {
          const r = JSON.parse(m.text);
          if (r?.type === 'tool_result' && typeof r.tool_use_id === 'string') results.set(r.tool_use_id, m.text);
        } catch { /* not a tool result */ }
      }
    }
  }
  const out: (Review | undefined)[] = threads.map(() => undefined);
  // `superseded` hides a blocker card, so it only counts when the host took it: a refused attempt changes nothing.
  const stands = (c: (typeof calls)[number]) => {
    if (c.review.outcome !== 'superseded') return true;
    const result = c.own ?? (c.toolUseId ? results.get(c.toolUseId) : undefined);
    return !!result && !REFUSED.test(result);
  };
  if (threads.length === 1) { out[0] = calls.filter(stands).at(-1)?.review; return out; }
  for (const call of calls) {
    if (!stands(call)) continue;
    const { toolUseId, review, own } = call;
    const result = own ?? (toolUseId ? results.get(toolUseId) : undefined);
    if (!result) continue;
    const hits = threads.flatMap((t, i) => t && result.includes(t) ? [i] : []);
    if (hits.length === 1) out[hits[0]] = review;
  }
  return out;
}
