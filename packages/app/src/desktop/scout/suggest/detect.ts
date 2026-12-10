/**
 * Suggested buckets, step 3: detection runs. `findSuggestions` is pure (mine → draft → cap). `runSuggestionDetection`
 * wraps it with the sample-data gate, the structured log event and loud failures. The UI's "Find suggestions"
 * calls `runSuggestionDetection({ ..., force: true })` and dispatches `{ type: "suggestions_add", buckets }`.
 */
import type { Bucket, ScoutState } from "../types";
import { matchBucket } from "../model";
import { clampWindow, mineCandidates, MIN_ACTED_ITEMS, type SkipReason } from "./mine";
import { draftBucket } from "./draft";
import type { HistorySignal } from "./history";
export { collectHistorySignals, gmailSources, serviceGmailSources, type HistorySignal, type HistoryResult, type HistoryError } from "./history";

/** Never more than this many suggestions waiting for the user at once. */
export const MAX_PENDING_SUGGESTIONS = 5;

export type DetectSkip = SkipReason | "draft_does_not_match";

/** Structured log event, one per run. */
export interface SuggestRunEvent {
  event: "scout.suggest.run";
  trigger: "auto" | "manual";
  at: string;
  windowDays: number;
  cutoff: string;
  itemsScanned: number;
  itemsUncaught: number;
  itemsWithManualAction: number;
  /** Gmail history signals inside the window (0 when none were passed), and how many were mail Scout has no item for. */
  historySignals: number;
  historySignalsNew: number;
  candidates: number;
  pendingBefore: number;
  created: number;
  createdPatterns: string[];
  skipped: Partial<Record<DetectSkip, number>>;
  /** First 20 skips past the thresholds (exclusions, overlaps, cap), for debugging. */
  skippedDetail: { pattern: string; reason: DetectSkip }[];
}

export interface FindResult { buckets: Bucket[]; event: SuggestRunEvent }

export const isPendingSuggestion = (b: Bucket): boolean => !!b.suggested && b.suggestion?.status === "pending";

/** Pure: new suggested buckets for `state` at `now`. Does not change `state`. */
export function findSuggestions(state: ScoutState, now: number, opts: { windowDays?: number; trigger?: "auto" | "manual"; signals?: HistorySignal[] } = {}): FindResult {
  const windowDays = clampWindow(opts.windowDays);
  const mined = mineCandidates({ items: state.items.items, buckets: state.buckets.buckets, checks: state.checks.checks, sources: state.items.sources, now, windowDays, signals: opts.signals });
  const pendingBefore = state.buckets.buckets.filter(isPendingSuggestion).length;
  let room = Math.max(0, MAX_PENDING_SUGGESTIONS - pendingBefore);
  const existingIds = new Set(state.buckets.buckets.map(b => b.id));
  const maxPriority = Math.max(0, ...state.buckets.buckets.map(b => b.priority));
  const skipped: { pattern: string; reason: DetectSkip }[] = [...mined.skipped];
  const out: Bucket[] = [];
  for (const c of mined.candidates) {
    if (room === 0) { skipped.push({ pattern: c.pattern, reason: "cap_reached" }); continue; }
    const draft = draftBucket(c, { now, windowDays, priority: maxPriority + 1 + out.length });
    // The drafted condition must actually catch what it was mined from.
    const ctx = { items: { sources: state.items.sources } };
    const caught = c.items.filter(i => matchBucket(draft, i, ctx).matches);
    if (caught.length < MIN_ACTED_ITEMS || existingIds.has(draft.id)) { skipped.push({ pattern: c.pattern, reason: existingIds.has(draft.id) ? "pattern_pending" : "draft_does_not_match" }); continue; }
    const bucket = caught.length === c.items.length ? draft : draftBucket({ ...c, items: caught, actedSame: Math.min(c.actedSame, caught.length) }, { now, windowDays, priority: draft.priority });
    out.push(bucket);
    room--;
  }
  const counts: Partial<Record<DetectSkip, number>> = {};
  for (const s of skipped) counts[s.reason] = (counts[s.reason] ?? 0) + 1;
  return {
    buckets: out,
    event: {
      event: "scout.suggest.run", trigger: opts.trigger ?? "manual", at: new Date(now).toISOString(), windowDays, cutoff: new Date(mined.cutoff).toISOString(),
      itemsScanned: mined.scanned, itemsUncaught: mined.uncaught, itemsWithManualAction: mined.withAction, historySignals: mined.signalsInWindow, historySignalsNew: mined.signalsOnly, candidates: mined.candidates.length,
      pendingBefore, created: out.length, createdPatterns: out.map(b => b.suggestion!.pattern), skipped: counts,
      skippedDetail: skipped.filter(s => s.reason !== "below_min_items" && s.reason !== "below_same_action").slice(0, 20),
    },
  };
}

/** Pure: adds suggested buckets to the state's bucket file (the reducer's `suggestions_add`). Ids already present are left alone. */
export function applySuggestions(state: ScoutState, buckets: Bucket[]): ScoutState {
  if (!buckets.length) return state;
  const have = new Set(state.buckets.buckets.map(b => b.id));
  const add = buckets.filter(b => !have.has(b.id));
  return add.length ? { ...state, buckets: { ...state.buckets, buckets: [...state.buckets.buckets, ...add] } } : state;
}

export interface RunOptions {
  state: ScoutState;
  now: number;
  /** true for the UI's "Find suggestions" (ignores the daily gate). */
  force?: boolean;
  /** Gmail history from `collectHistorySignals` (fetch first, then detect). Merged with Scout-side actions, deduped by message id. */
  signals?: HistorySignal[];
  log?: (event: SuggestRunEvent) => void;
  /** Called with a user-facing message on failure (after console.error). */
  onError?: (message: string) => void;
}
export type RunOutcome = { ran: false; reason: "sample_data" } | { ran: true; buckets: Bucket[]; event: SuggestRunEvent } | { ran: false; reason: "failed"; error: string };

const defaultLog = (e: SuggestRunEvent) => console.info("[scout.suggest]", JSON.stringify(e));

/**
 * Runs detection with logging. Automatic runs skip sample data; forced runs always run. The cadence gate lives in suggest-settings.ts.
 * Never swallows a failure: console.error, `onError`, and `{ ran: false, reason: "failed" }`.
 * The caller persists the result through the normal bucket path: `dispatch({ type: "suggestions_add", buckets })`.
 */
export function runSuggestionDetection(o: RunOptions): RunOutcome {
  try {
    if (!o.force && o.state.sample) return { ran: false, reason: "sample_data" };
    const r = findSuggestions(o.state, o.now, { trigger: o.force ? "manual" : "auto", signals: o.signals });
    (o.log ?? defaultLog)(r.event);
    return { ran: true, buckets: r.buckets, event: r.event };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error("[scout.suggest] detection failed", e);
    o.onError?.(`Could not look for suggested buckets: ${error}`);
    return { ran: false, reason: "failed", error };
  }
}
