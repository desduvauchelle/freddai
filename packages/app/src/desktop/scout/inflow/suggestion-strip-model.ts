/** Pure selection for the inbox "Suggested buckets" strip. No React, no clock. */
import type { Bucket, ScoutState } from "../types";
import { pendingSuggestions } from "../rules/rules-model";
import { bucketCoversSource, suggestionTargetSourceId } from "../model";

export const STRIP_CAP = 3;

export interface StripEntry {
  bucket: Bucket;
  /** One line: the suggestion summary, else the description. */
  reason: string;
  /** Emails of the selected account the suggestion matched (all matched emails with "all"). */
  count: number;
  /** The one inbox "Add bucket" will put the bucket in (see `suggestionTargetSourceId`), so the row can show it. */
  targetSourceId?: string;
}

/** Source ids a matched email id can point at: an item's source, or `gmail:<account-or-source>:<msgId>` snapshots. */
function matchedSourceOf(state: ScoutState, id: string): string | undefined {
  const item = state.items.items.find(i => i.id === id);
  if (item) return item.sourceId;
  const m = /^gmail:([^:]+):/.exec(id);
  if (!m) return undefined;
  const key = m[1]!.toLowerCase();
  return state.items.sources.find(s => s.id === key || s.id.toLowerCase() === key || s.account.toLowerCase() === key)?.id;
}

/** Ids of the emails a suggestion matched: the pattern's matched ids plus the positive examples. */
function matchedIds(b: Bucket): string[] {
  return [...new Set([...(b.suggestion?.matchedItemIds ?? []), ...(b.suggestion?.matched?.map(m => m.id) ?? []), ...(b.examples?.positive ?? [])])];
}

/** Pending suggestions relevant to the selected account ("all" or undefined = every one), in state order. Relevant = a matched email is from the account, or its explicit `sourceIds` include it. */
export function suggestionStripEntries(state: ScoutState, selected: string | undefined): StripEntry[] {
  const all = !selected || selected === "all";
  const out: StripEntry[] = [];
  for (const bucket of pendingSuggestions(state)) {
    const ids = matchedIds(bucket);
    const count = all ? ids.length : ids.filter(id => matchedSourceOf(state, id) === selected).length;
    const scoped = bucketCoversSource(bucket, selected);
    if (!all && count === 0 && !scoped) continue;
    const targetSourceId = suggestionTargetSourceId(state, bucket, selected);
    // Only the target inbox's mail is attached, so that is the count shown.
    const shown = targetSourceId ? ids.filter(id => matchedSourceOf(state, id) === targetSourceId).length : count;
    out.push({ bucket, reason: (bucket.suggestion?.summary ?? bucket.description ?? bucket.catches?.summary ?? "").trim(), count: shown, ...(targetSourceId ? { targetSourceId } : {}) });
  }
  return out;
}

/** First `STRIP_CAP` entries, or all when expanded. */
export const visibleEntries = (entries: StripEntry[], expanded: boolean): StripEntry[] => (expanded ? entries : entries.slice(0, STRIP_CAP));
