import type { Session } from "@freddai/shared/agent/types";

/** Client-side flag on a session whose messages are the last known ones (host refresh pending). Never sent to the host. */
export type RetainedSession = Session & { transcriptStale?: boolean };

export const RETENTION_MAX_THREADS = 30;
export const RETENTION_MAX_MESSAGES = 20_000;

type Held = { messages: Session["messages"]; historyBefore: Session["historyBefore"] };

/**
 * A bounded LRU of transcripts the client has held, keyed by thread id. It is a VIEW layer: the raw snapshot stays exactly what
 * the host sent (so `loadedThreads` and delta merging are unaffected); `overlay` only fills in the messages of a thread the host
 * stripped (`transcriptLoaded: false`) and marks it `transcriptStale`. The host is authoritative: a loaded transcript replaces
 * the held one wholesale, and a thread gone from the snapshot is dropped.
 */
export function createTranscriptRetention({ maxThreads = RETENTION_MAX_THREADS, maxMessages = RETENTION_MAX_MESSAGES }: { maxThreads?: number; maxMessages?: number } = {}) {
  // Map iteration order is recency order: first = least recently viewed.
  const held = new Map<string, Held>();
  let total = 0;
  const overlays = new WeakMap<Session, { held: Held; result: RetainedSession }>();
  const drop = (id: string) => { const h = held.get(id); if (h) { total -= h.messages.length; held.delete(id); } };
  const touch = (id: string) => { const h = held.get(id); if (h) { held.delete(id); held.set(id, h); } };
  function evict(protectedIds: ReadonlySet<string>) {
    for (const id of [...held.keys()]) {
      if (held.size <= maxThreads && total <= maxMessages) return;
      if (!protectedIds.has(id)) drop(id);
    }
  }
  return {
    /** Call with each accepted raw snapshot: stores loaded transcripts, drops threads that no longer exist, and evicts down to the bounds (never `openIds`). */
    record(sessions: readonly Session[], openIds: readonly string[] = []): void {
      const present = new Set(sessions.map(s => s.id));
      for (const id of [...held.keys()]) if (!present.has(id)) drop(id);
      for (const s of sessions) {
        if (s.transcriptLoaded !== true || s.deleted_at != null) { if (s.deleted_at != null) drop(s.id); continue; }
        if (!s.messages.length) { drop(s.id); continue; } // host says the thread is empty: authoritative
        if (held.get(s.id)?.messages === s.messages) continue; // unchanged: keep its place in the recency order
        drop(s.id); // wholesale replace, then re-insert as most recent
        held.set(s.id, { messages: s.messages, historyBefore: s.historyBefore });
        total += s.messages.length;
      }
      for (const id of openIds) touch(id);
      evict(new Set(openIds));
    },
    /** The sessions as the UI should see them: a stripped thread we hold gets its last known messages and `transcriptStale: true`. Reference-stable per input session. */
    overlay(sessions: readonly Session[]): Session[] {
      let changed = false;
      const out = sessions.map(s => {
        if (s.transcriptLoaded !== false) return s;
        const h = held.get(s.id);
        if (!h) return s;
        const memo = overlays.get(s);
        if (memo && memo.held === h) return memo.result;
        const result: RetainedSession = { ...s, messages: h.messages, ...(h.historyBefore !== undefined ? { historyBefore: h.historyBefore } : {}), transcriptStale: true };
        overlays.set(s, { held: h, result });
        changed = true;
        return result;
      });
      return changed || out.some((s, i) => s !== sessions[i]) ? out : (sessions as Session[]);
    },
    touch,
    has: (id: string) => held.has(id),
    ids: () => [...held.keys()],
    get size() { return held.size; },
    get messageCount() { return total; },
    clear() { held.clear(); total = 0; },
  };
}
export type TranscriptRetention = ReturnType<typeof createTranscriptRetention>;
