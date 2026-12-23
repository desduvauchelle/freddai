import { useEffect, useState } from 'react';
import { threadFailure, type ThreadView } from '../desktop/voiceCall';
import type { CompanionClient, ThreadReplyState } from './companion';
import { logCall } from './call-diagnostics';

type Msg = { id: string; role: string; text: string };
const BUSY = ['starting', 'running', 'waiting'];
/** How long the Mac may hold one request. On the relay it answers at once, so the loop paces itself (`FAST_POLL_MS`). */
export const LONG_POLL_MS = 12_000;
export const FAST_POLL_MS = 150;

/**
 * One thread view for the call controller from the two sources: the 2 s snapshot (`thread`) and the thin live feed.
 * The feed wins only when it is at least as new (`updated`), text for a message id never shrinks, and a message
 * is added once (by id), after its turn's user message, so the snapshot and the feed can never duplicate or reorder text.
 */
export function mergeReplyFeed(thread: { id: string; status: string; error?: string | null; updated: number; messages: readonly Msg[] } | undefined, feed: ThreadReplyState | undefined): ThreadView {
  const base = thread?.messages ?? [];
  const baseView: ThreadView = { busy: BUSY.includes(thread?.status || ''), messages: base.slice() as Msg[], failed: threadFailure(thread) };
  if (!thread || !feed || feed.thread !== thread.id) return baseView;
  const fresher = feed.updated >= thread.updated;
  const messages = base.slice() as Msg[];
  let insertAt = messages.length;
  if (feed.user) {
    const at = messages.findIndex(m => m.id === feed.user!.id);
    if (at < 0) {
      // The snapshot has not caught up with this turn's user message: only a fresher feed may introduce it.
      if (!fresher) return baseView;
      messages.push({ id: feed.user.id, role: 'user', text: feed.user.text });
      insertAt = messages.length;
    } else {
      const next = messages.findIndex((m, i) => i > at && m.role === 'user');
      insertAt = next < 0 ? messages.length : next;
    }
  }
  for (const reply of feed.assistants) {
    const at = messages.findIndex(m => m.id === reply.id);
    if (at >= 0) { if (reply.text.length > messages[at].text.length) messages[at] = { ...messages[at], text: reply.text }; }
    else if (fresher) { messages.splice(insertAt, 0, { id: reply.id, role: 'assistant', text: reply.text }); insertAt++; }
  }
  return fresher
    ? { busy: feed.turn === 'running', messages, failed: threadFailure({ status: feed.status, error: feed.error }) }
    : { ...baseView, messages };
}

// Keep native promise resolution distinct from the subsequent controller effect.
// Weak keys avoid adding diagnostics to the feed, cursor or serialized payload.
const feedArrival = new WeakMap<ThreadReplyState, number>();
type FeedLog = (name: string, fields: Record<string, unknown>) => void;
/**
 * The long-poll loop: ask the Mac for the thread's reply state, holding until it moves past the last cursor.
 * Any failure is loud (named log event with the reason, `onProblem`) and the loop keeps retrying with a backoff
 * while the snapshot poll carries the call on its own; recovery is logged and clears the problem.
 */
export async function runReplyFeed({ client, thread, signal, onState, onProblem, log = logCall, sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms)) }: {
  client: Pick<CompanionClient, 'threadReply'>; thread: string; signal: AbortSignal;
  onState: (state: ThreadReplyState) => void; onProblem: (message: string | null) => void; log?: FeedLog; sleep?: (ms: number) => Promise<void>;
}) {
  if (!client.threadReply) return;
  let cursor: string | undefined, failures = 0;
  while (!signal.aborted) {
    try {
      const state = await client.threadReply({ thread, cursor, waitMs: LONG_POLL_MS });
      if (signal.aborted) return;
      if (failures) { log('reply_feed_recovered', { thread, after_failures: failures }); onProblem(null); failures = 0; }
      cursor = state.cursor;
      if (state.changed) {
        feedArrival.set(state, Date.now());
        onState(state);
      }
      // The Mac answered at once (relay, or an old long-poll budget of 0): pace the loop ourselves.
      if (!state.held && !state.changed) await sleep(FAST_POLL_MS);
    } catch (error) {
      if (signal.aborted) return;
      failures++;
      const reason = error instanceof Error ? error.message : String(error);
      if (failures === 1 || failures % 5 === 0) log('reply_feed_failed', { thread, reason, consecutive: failures, fallback: 'snapshot_only', retry_ms: Math.min(1000 * failures, 5000) });
      onProblem(`Call replies: live updates unavailable (${reason}); replies may arrive up to 2 s late.`);
      await sleep(Math.min(1000 * failures, 5000));
    }
  }
}

/** Runs the feed while a call is active on `threadId`; `problem` is the loud fallback notice (null when healthy). */
export function useCallReplyFeed(client: CompanionClient, threadId: string | undefined, active: boolean) {
  const [feed, setFeed] = useState<ThreadReplyState>();
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!active || !threadId || !client.threadReply) return;
    const abort = new AbortController();
    void runReplyFeed({ client, thread: threadId, signal: abort.signal, onState: setFeed, onProblem: setProblem });
    return () => { abort.abort(); setFeed(undefined); setProblem(null); };
  }, [client, threadId, active]);
  return { feed: feed?.thread === threadId ? feed : undefined, problem };
}

/**
 * Per reply, the first time its text reached the controller: phone time (`Date.now()`), the source that had it first and,
 * from the feed, the Mac's own time when the text first appeared (Mac clock; `mac_now_ms` at answer time lets the log reader
 * correct for skew) plus the feed answer's size. Baseline: every assistant message with text in the first loaded snapshot
 * and in the first feed answer is an earlier turn and is never logged. Nothing is baselined or logged while the thread's
 * messages are still loading (`loaded` false), so a late-arriving history cannot be mistaken for new replies.
 */
export function createFirstTextTracker(log: FeedLog = logCall, now: () => number = Date.now) {
  const seen = new Set<string>();
  let started = false, feedBaselined = false;
  return (thread: string, view: ThreadView, snapshotMessages: readonly Msg[], feed?: ThreadReplyState, loaded = true) => {
    if (!loaded) return;
    if (feed && !feedBaselined) {
      feedBaselined = true;
      if (!started) for (const a of feed.assistants ?? []) if (a.text.trim()) seen.add(a.id);
    }
    const fromSnapshot = new Set(snapshotMessages.filter(m => m.role === 'assistant' && m.text.trim()).map(m => m.id));
    for (const m of view.messages) {
      if (m.role !== 'assistant' || !m.text.trim() || seen.has(m.id)) continue;
      seen.add(m.id);
      if (!started) continue;
      const viaFeed = feed?.assistants?.find(a => a.id === m.id) ?? (feed?.assistant?.id === m.id ? feed.assistant : undefined);
      const received = now();
      const arrived = viaFeed && feed ? feedArrival.get(feed) : undefined;
      log('reply_first_text', {
        ...(arrived === undefined ? {} : { feed_resolved_ms: arrived, effect_delay_ms: received - arrived }),
        thread, message: m.id, source: fromSnapshot.has(m.id) ? 'snapshot' : 'thin', phone_received_ms: received,
        mac_first_text_ms: viaFeed ? ((viaFeed as { firstTextAtMs?: number | null }).firstTextAtMs ?? (feed!.assistant?.id === m.id ? feed!.firstTextAtMs : null)) : null,
        mac_now_ms: feed?.macNowMs ?? null, feed_bytes: feed ? JSON.stringify(feed).length : null, chars: m.text.length,
      });
    }
    started = true;
  };
}
