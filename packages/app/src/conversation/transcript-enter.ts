// Which transcript rows ease in. Pure so each rule is pinned by a test; ThreadTranscript wires it.

/** A burst of more new rows than this in one commit is a reconcile (cache to live, a long catch-up), not a live arrival. */
export const MAX_LIVE_ENTRIES = 4;
/** How long a row that started to ease in stays marked, so a re-render (the next streamed token, a poll) cannot cut its animation short. Longer than the animation. */
export const ENTER_LATCH_MS = 1000;

/** `live`: the rows came from the live Mac in this commit. `ever`: some commit up to and including this one was live (defaults to `live`). */
export type EnterSnapshot = { ids: readonly string[]; live: boolean; ever?: boolean };

/**
 * Ids that arrived live since `previous` and should ease in. Never: the first render, rows that are not live now (a disk cache, "Updating...") or that never were
 * (the transcript has only shown the cache so far, however many commits that took),
 * an empty previous list (hydration), rows prepended or inserted above the old tail (history pages), a window with nothing in common, or a bulk arrival.
 * Only rows appended after the last row both snapshots share qualify.
 */
export function enteringIds(previous: EnterSnapshot | null, next: EnterSnapshot): Set<string> {
  const out = new Set<string>();
  if (!previous || !(previous.ever ?? previous.live) || !next.live || !previous.ids.length) return out;
  const before = new Set(previous.ids);
  let lastShared = -1;
  next.ids.forEach((id, i) => { if (before.has(id)) lastShared = i; });
  if (lastShared < 0) return out;
  for (let i = lastShared + 1; i < next.ids.length; i++) if (!before.has(next.ids[i])) out.add(next.ids[i]);
  return out.size > MAX_LIVE_ENTRIES ? new Set() : out;
}

/** Drops latch entries older than `ENTER_LATCH_MS`; returns whether anything was dropped. */
export function pruneLatch(latch: Map<string, number>, now: number): boolean {
  let dropped = false;
  for (const [id, at] of latch) if (now - at > ENTER_LATCH_MS) { latch.delete(id); dropped = true; }
  return dropped;
}

/** Direct children of the transcript that are cards the user must answer (a permission request, a task proposal). Not rows: they are not part of the message ids. */
export const ANSWER_CARDS = 'fieldset, .proposal-questions';

/**
 * Cards in `root` that mounted since the last call. Everything seen is remembered; only when `armed` (the transcript already showed live rows in an earlier commit)
 * are the new ones returned, so a card that was there at hydration or came with the disk cache never animates.
 */
export function arrivingCards(root: Element, seen: WeakSet<Element>, armed: boolean): Element[] {
  const fresh: Element[] = [];
  for (const child of Array.from(root.children)) {
    if (!child.matches(ANSWER_CARDS) || seen.has(child)) continue;
    seen.add(child);
    if (armed) fresh.push(child);
  }
  return fresh;
}

/** How long after an outgoing bubble disappears its host echo still counts as the same message (the echo can land a commit or two later than the bubble leaves). */
export const PENDING_ECHO_MS = 3000;

/** Pending texts seen in the last `PENDING_ECHO_MS`, refreshed by the texts pending now. */
export function rememberPending(previous: ReadonlyMap<string, number> | undefined, texts: readonly string[], now: number): Map<string, number> {
  const next = new Map<string, number>();
  for (const [text, at] of previous ?? []) if (now - at <= PENDING_ECHO_MS) next.set(text, at);
  for (const text of texts) next.set(text, now);
  return next;
}
