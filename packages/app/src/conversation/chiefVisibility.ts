import type { Message } from '@freddai/shared/agent/types';
import { extractCardFields } from './callbackFields';
import { cardStatus, rowReviews, type Review, type StatusKey } from './callbackStatus';
import type { HistoricCallback } from './legacyCallback';
import type { TranscriptItem } from './transcript';

/**
 * What the Master Chief chat shows. The owner wants a card only for (a) the final completion of a delegated task, (b) a decision he must make,
 * (c) a real blocker. Everything else (launches, check-ins, overdue timers, auto-review, send-backs, intermediate results) stays out of the chat.
 * Pure display filter: stored history is never changed, and `show: true` returns today's behaviour.
 */
export type CardKind = 'final' | 'decision' | 'blocker' | 'routine';
/** `routine` the row is not a final/decision/blocker; `superseded` a later card for the same thread replaces it; `routine_notice` a heartbeat or report-check reply. */
export type HideReason = 'routine' | 'superseded' | 'routine_notice';

/** One grouped run of transcript items (see `callbackRows`). `legacy` rows were synthesised from old wake text and carry no review. */
export type ChiefRow = { indices: number[]; callback?: HistoricCallback; spoken: boolean; legacy?: boolean };

export type RowVerdict = {
  id: string; kinds: CardKind[]; keys: StatusKey[]; shown: boolean; reason?: HideReason;
  /** A shown multi-target row lists only these targets (indexes): the ones this row is the latest card for. Absent = all of them. */ keep?: number[];
};
export type ChiefStats = {
  /** Rows that would be cards today. */ cards: number;
  shown: number;
  hidden: Record<HideReason, number>;
  /** Hidden rows by the status the card would have had. */ routineBy: Partial<Record<StatusKey | 'status_report', number>>;
  /** Shown cards by kind. */ shownBy: Record<'final' | 'decision' | 'blocker', number>;
};
export type ChiefVisibility = {
  /** `rows` with rows that repeat a callback id folded into the first one (one card per id). */ rows: ChiefRow[];
  /** Index into `rows` -> why the whole row is not rendered. */ hiddenRows: Map<number, HideReason>;
  /** Index into `items` -> why this chief reply (or its reasoning) is not rendered. */ hiddenItems: Map<number, HideReason>;
  verdicts: (RowVerdict | undefined)[];
  /** Callback ids of the cards that render (dismissed ones included: the card hides itself). */ visibleCardIds: string[];
  /** Callback ids that appeared in more than one row. */ duplicates: string[];
  stats: ChiefStats;
};

const messageOf = (item: TranscriptItem): Message => item.kind === 'tools' ? item.messages[0] : item.message;
const norm = (s?: string | null) => (s ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
const FINAL_ID = /^report-back-.+-final/;
const OUTCOMES = ['accepted', 'not_met', 'needs_user', 'superseded'];

/** The review the host itself recorded on a report-back message: `report_back.review`, or the `report-back-<todo>-final…` completion message. */
function hostReview(m: Message): Review | undefined {
  const rb = m.report_back;
  if (!rb) return undefined;
  const r = rb.review;
  if (r && typeof r.outcome === 'string' && OUTCOMES.includes(r.outcome))
    return { outcome: r.outcome as Review['outcome'], outcomeLine: r.outcome_line || undefined, userQuestion: r.user_question || undefined };
  if (FINAL_ID.test(m.id) && rb.state === 'done') return { outcome: 'accepted' };
  return undefined;
}

/** Rows that carry one callback id in more than one place become one row (one card per id, one React key). */
export function mergeDuplicateRows(rows: readonly ChiefRow[]): { rows: ChiefRow[]; duplicates: string[] } {
  const first = new Map<string, ChiefRow>();
  const out: ChiefRow[] = [], duplicates: string[] = [];
  for (const row of rows) {
    const id = row.callback?.id;
    const seen = id ? first.get(id) : undefined;
    if (!id) { out.push(row); continue; }
    if (!seen) { const copy = { ...row, indices: [...row.indices] }; first.set(id, copy); out.push(copy); continue; }
    if (!duplicates.includes(id)) duplicates.push(id);
    seen.indices = [...seen.indices, ...row.indices].sort((a, b) => a - b);
    seen.spoken ||= row.spoken;
  }
  return { rows: out, duplicates };
}

const KIND: Partial<Record<StatusKey, CardKind>> = {
  completed: 'final', research: 'final', decision: 'decision', check: 'decision', blocked: 'blocker', failed: 'blocker',
};

/** Per target: the card kind this row would show, from the review, the host's report metadata, the reply's STATUS line and the thread state. */
function classify(items: readonly TranscriptItem[], row: ChiefRow): { kinds: CardKind[]; keys: StatusKey[]; status: boolean } {
  const callback = row.callback!;
  const targets = callback.targets;
  const threads = targets.map(t => t.thread);
  const single = targets.length === 1;
  const reviews = rowReviews(items, row.indices, threads);
  let replyStatus: string | null = null, statusReport = false;
  for (const i of row.indices) {
    const m = messageOf(items[i]);
    if (m.report_back) {
      if (m.report_back.mode === 'status') statusReport = true;
      const host = hostReview(m);
      if (host && single) reviews[0] = host;
    }
    if (single && replyStatus === null && m.role === 'assistant' && m.text.trim()) replyStatus = extractCardFields(m.text).status;
  }
  const keys = targets.map((t, i) => cardStatus({ state: t.state, cardStatus: (t as { card?: { status?: string | null } | null }).card?.status, replyStatus: single ? replyStatus : null, review: reviews[i] }).key);
  if (statusReport) return { kinds: targets.map(() => 'routine' as const), keys, status: true };
  if (row.legacy && !reviews.some(Boolean)) {
    // Old wake text without a review: only what the reply itself says is a decision or a blocker.
    const s = norm(replyStatus);
    const kind: CardKind = s === 'DECISION NEEDED' || s === 'NEEDS YOUR CHECK' ? 'decision' : s === 'BLOCKED' ? 'blocker' : 'routine';
    return { kinds: targets.map(() => kind), keys, status: false };
  }
  return { kinds: keys.map(k => KIND[k] ?? 'routine'), keys, status: false };
}

const ROUTINE_NOTICE = /^(Heartbeat \(scheduled check-in|Report check \(host notice)/;
const isRoutineNotice = (m: Message) => m.role === 'user' && (m.origin === 'host' || (!m.origin && /^heartbeat/.test(m.id))) && ROUTINE_NOTICE.test(m.text);
/** A reply that must stay: it carries a thing for the owner to decide or check, or says the work is blocked. */
function worthKeeping(text: string) {
  const f = extractCardFields(text);
  const s = norm(f.status);
  return !!f.decide || !!f.youCheck || s === 'BLOCKED' || s === 'DECISION NEEDED';
}

/**
 * Decides which rows and replies of a Master Chief transcript render.
 * Cards: only the latest final/decision/blocker row per thread (earlier ones are `superseded`; a routine row never replaces anything; a row with
 * several targets stays while it is the latest for at least one). Plain lines: the chief's replies in a turn that a Heartbeat or Report check
 * host notice started are `routine_notice`, unless they carry DECIDE / YOU CHECK or STATUS BLOCKED / DECISION NEEDED.
 * `show: true` hides nothing (only duplicate ids are folded together).
 */
export function chiefVisibility(items: readonly TranscriptItem[], rawRows: readonly ChiefRow[], { show = false }: { show?: boolean } = {}): ChiefVisibility {
  const { rows, duplicates } = mergeDuplicateRows(rawRows);
  const hiddenRows = new Map<number, HideReason>(), hiddenItems = new Map<number, HideReason>();
  const verdicts: (RowVerdict | undefined)[] = rows.map(() => undefined);
  const stats: ChiefStats = { cards: 0, shown: 0, hidden: { routine: 0, superseded: 0, routine_notice: 0 }, routineBy: {}, shownBy: { final: 0, decision: 0, blocker: 0 } };
  const infos = rows.map(row => row.callback && row.spoken ? classify(items, row) : undefined);
  // The latest card-worthy row per thread (a thread a card lists is decided per target, by `thread || callback id`).
  const latest = new Map<string, number>();
  if (!show) infos.forEach((info, r) => info?.kinds.forEach((kind, t) => { if (kind !== 'routine') latest.set(rows[r].callback!.targets[t].thread || rows[r].callback!.id, r); }));
  rows.forEach((row, r) => {
    const info = infos[r];
    if (!info || !row.callback) return;
    stats.cards++;
    let reason: HideReason | undefined, keep: number[] | undefined;
    if (!show) {
      const threadOf = (t: number) => row.callback!.targets[t].thread || row.callback!.id;
      const worthy = info.kinds.flatMap((kind, t) => kind === 'routine' ? [] : [t]);
      keep = worthy.filter(t => latest.get(threadOf(t)) === r);
      if (!worthy.length) reason = 'routine';
      else if (!keep.length) reason = 'superseded';
      else if (keep.length === info.kinds.length) keep = undefined;
    }
    verdicts[r] = { id: row.callback.id, kinds: info.kinds, keys: info.keys, shown: !reason, reason, ...(keep ? { keep } : {}) };
    if (reason) {
      hiddenRows.set(r, reason);
      stats.hidden[reason]++;
      if (reason === 'routine') { const key = info.status ? 'status_report' : info.keys[0]; stats.routineBy[key] = (stats.routineBy[key] ?? 0) + 1; }
    } else {
      stats.shown++;
      const kind = info.kinds.find((k, t) => k !== 'routine' && (!keep || keep.includes(t))) as 'final' | 'decision' | 'blocker' | undefined;
      if (kind) stats.shownBy[kind]++;
    }
  });
  if (!show) hidePlainRoutine(items, rows, hiddenItems, stats);
  const visibleCardIds = rows.flatMap((row, r) => row.callback && row.spoken && !hiddenRows.has(r) ? [row.callback.id] : []);
  return { rows, hiddenRows, hiddenItems, verdicts, visibleCardIds, duplicates, stats };
}

/** Chief replies (and their reasoning) in a turn started by a Heartbeat or Report check notice. Card rows are judged above, not here. */
function hidePlainRoutine(items: readonly TranscriptItem[], rows: readonly ChiefRow[], hidden: Map<number, HideReason>, stats: ChiefStats) {
  const inCard = new Set<number>();
  for (const row of rows) if (row.callback) for (const i of row.indices) inCard.add(i);
  let turn: { replies: number[]; reasoning: number[]; kept: number } | null = null;
  const close = () => {
    if (turn) {
      for (const i of turn.replies) hidden.set(i, 'routine_notice');
      // Reasoning belongs to the replies; keep it only when a reply of the turn stays.
      if (turn.replies.length && !turn.kept) for (const i of turn.reasoning) hidden.set(i, 'routine_notice');
      stats.hidden.routine_notice += turn.replies.length;
    }
    turn = null;
  };
  items.forEach((item, i) => {
    const m = messageOf(item);
    if (item.kind === 'message' && m.role === 'user') { close(); if (isRoutineNotice(m)) turn = { replies: [], reasoning: [], kept: 0 }; return; }
    if (!turn || inCard.has(i) || m.report_back || item.kind !== 'message') return;
    if (m.role === 'reasoning') { turn.reasoning.push(i); return; }
    if (m.role !== 'assistant' || (!m.text.trim() && !m.attachments?.length)) return;
    if (m.attachments?.length || worthKeeping(m.text)) turn.kept++;
    else turn.replies.push(i);
  });
  close();
}
