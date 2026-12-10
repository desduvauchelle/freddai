/**
 * Phone-side inbox filter helpers. The selection rules (key, "all" or one source id, which sources are filterable, fallback to "all",
 * row matching) live in desktop/scout/inbox-filter.ts and are imported, never copied. Only phone wording lives here.
 */
import { inboxOptions, type InboxOption } from '../../desktop/scout/inbox-filter';
import type { Source } from '../../desktop/scout/types';

export { ALL_INBOXES, INBOX_FILTER_KEY, inboxFilterName, inboxMatchesAccount, inboxMatchesBucket, inboxMatchesSource, inboxOptions, readInboxFilter, resolveInboxFilter, writeInboxFilter, type InboxOption } from '../../desktop/scout/inbox-filter';

/** More inboxes than this switch the filter from chips to one "Inbox: Name" button with a bottom sheet. */
export const MAX_CHIP_INBOXES = 4;

/**
 * The label of an inbox chip: a nickname as is; an address as its local part, or the whole address when another inbox shares that local part.
 * The full name stays in the sheet and in accessible names.
 */
export function chipLabel(option: Pick<InboxOption, 'name'>, options: readonly Pick<InboxOption, 'name'>[]): string {
  const at = option.name.indexOf('@');
  if (at <= 0) return option.name;
  const local = option.name.slice(0, at).toLowerCase();
  const clash = options.filter(o => o !== option && o.name.toLowerCase().startsWith(`${local}@`)).length > 0;
  return clash ? option.name : option.name.slice(0, at);
}

/** The inbox a row came from, for its chip under "All inboxes": the source's own filter name, undefined for a source that is not a filterable inbox. */
export function inboxNameOfSource(sources: readonly Source[], sourceId: string | undefined): string | undefined {
  if (!sourceId) return undefined;
  const s = sources.find(x => x.id === sourceId);
  return s ? inboxOptions([{ ...s, paused: false, removed: false }])[0]?.name : undefined;
}

/** Words for a filtered list with nothing in it. */
export const filteredEmptyText = (inbox: string, what: string): string => `No ${what} in ${inbox}.`;
export const SHOW_ALL_INBOXES = 'Show all inboxes';
