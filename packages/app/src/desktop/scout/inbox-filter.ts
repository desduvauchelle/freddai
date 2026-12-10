/**
 * The Scout pane's ONE inbox filter: "all" or a single source id, shared by every page. Pure helpers only (no React, no DOM, no storage
 * globals) so the phone's Scout can import them. Storage contract: localStorage key `freddai.scout.inboxFilter`, value = the source id or "all".
 */
import type { Bucket, Item, Source, SourceKind } from "./types";

export const INBOX_FILTER_KEY = "freddai.scout.inboxFilter";
export const ALL_INBOXES = "all";

/** The short name of an inbox everywhere the filter shows it: its nickname when set, else its address (else its label for non-address accounts). */
export const inboxShortName = (s: Pick<Source, "nickname" | "label" | "account">): string => s.nickname?.trim() || (s.account.includes("@") ? s.account : s.label?.trim() || s.account);

export interface InboxOption { id: string; name: string; account: string; kind: SourceKind; /** Badge hue, stable by position so neighbours never look alike. */ hue: number }

/** Spread-out hues so neighbouring inbox badges never look alike. */
const BADGE_HUES = [215, 25, 150, 285, 340, 55];

/**
 * The inboxes one can filter by: mail sources that are switched on (not removed, not paused), once per name (a second connection to the same
 * account is the same inbox to the person). Same rule the Inflow page always used for its selector. Only Gmail sources are listed on purpose:
 * the host's sync, the import (`scout_import.rs`) and the Inflow/Feed/Overview pages deal in mail only; Slack/Zoom/Meet sources exist only in the sample fixture.
 */
export function inboxOptions(sources: readonly Source[] | undefined): InboxOption[] {
  const live = (sources ?? []).filter(s => !s.removed && !s.paused && s.kind === "gmail");
  return live.filter((s, n) => live.findIndex(x => inboxShortName(x) === inboxShortName(s)) === n)
    .map((s, n) => ({ id: s.id, name: inboxShortName(s), account: s.account, kind: s.kind, hue: BADGE_HUES[n % BADGE_HUES.length]! }));
}

/** The filter to use for a stored value: the stored id when it is still a listed inbox, else "all". */
export function resolveInboxFilter(stored: string | null | undefined, options: readonly Pick<InboxOption, "id">[]): string {
  return stored && stored !== ALL_INBOXES && options.some(o => o.id === stored) ? stored : ALL_INBOXES;
}

/** Reads the stored filter from a storage-like object. Never throws (private mode, quota): a broken store reads as "all". */
export function readInboxFilter(storage: Pick<Storage, "getItem"> | undefined): string {
  try { return storage?.getItem(INBOX_FILTER_KEY) || ALL_INBOXES; } catch { return ALL_INBOXES; }
}
/** Writes the filter. Returns an error text when the store refused (the caller logs it; the in-memory selection still works). */
export function writeInboxFilter(storage: Pick<Storage, "setItem"> | undefined, id: string): string | undefined {
  try { storage?.setItem(INBOX_FILTER_KEY, id); return undefined; } catch (e) { return e instanceof Error ? e.message : String(e); }
}

/** Does a row of `sourceId` show under `filter`? "all" shows everything, including rows with no inbox; one inbox shows only its own rows. */
export const inboxMatchesSource = (filter: string, sourceId: string | undefined): boolean => filter === ALL_INBOXES || sourceId === filter;
/** Does a bucket show under `filter`? Strict, like mail routing: "all" shows every bucket (unbound ones too); one inbox shows only buckets listing it. */
export const inboxMatchesBucket = (filter: string, bucket: Pick<Bucket, "sourceIds">): boolean => filter === ALL_INBOXES || !!bucket.sourceIds?.includes(filter);
/** Does a row known only by its mail address (a Feed post) show under `filter`? Compared case-insensitively against the filtered inbox's address. */
export function inboxMatchesAccount(filter: string, sources: readonly Pick<Source, "id" | "account">[], account: string | undefined): boolean {
  if (filter === ALL_INBOXES) return true;
  const want = sources.find(s => s.id === filter)?.account.trim().toLowerCase();
  return !!want && !!account && account.trim().toLowerCase() === want;
}

/** Need-you items per inbox, plus the total under "all": the counts the filter shows on Inflow and Overview. */
export function needYouCounts(items: readonly Pick<Item, "sourceId" | "status">[]): Record<string, number> {
  const out: Record<string, number> = { [ALL_INBOXES]: 0 };
  for (const i of items) {
    if (i.status !== "to_check" && i.status !== "needs_review") continue;
    out[ALL_INBOXES]! += 1;
    out[i.sourceId] = (out[i.sourceId] ?? 0) + 1;
  }
  return out;
}

/** "name" of the filtered inbox for empty states; undefined under "all" or when the id is unknown. */
export const inboxFilterName = (filter: string, options: readonly Pick<InboxOption, "id" | "name">[]): string | undefined => options.find(o => o.id === filter)?.name;

/**
 * Every inbox a bucket lists, in the bucket's own `sourceIds` order (the order the Inboxes card and the list row count use).
 * An id that no longer resolves to a source, or whose source is removed, is counted in `removed` and never dropped silently.
 */
export function bucketInboxes<S extends Pick<Source, "id" | "removed">>(sourceIds: readonly string[] | undefined, sources: readonly S[]): { inboxes: S[]; removed: number } {
  const inboxes: S[] = []; let removed = 0;
  for (const id of sourceIds ?? []) {
    const s = sources.find(x => x.id === id);
    if (s && !s.removed) inboxes.push(s); else removed += 1;
  }
  return { inboxes, removed };
}
export const removedInboxesText = (n: number): string => `${n} removed ${n === 1 ? "inbox" : "inboxes"}`;
