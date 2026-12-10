import type { ReactNode } from "react";
import { InboxFilter, InboxScopeProvider, useInboxFilterState } from "./InboxFilter";
import { INBOX_FILTER_KEY } from "./inbox-filter";
import type { Bucket, ScoutState } from "./types";

/** What ScoutApp does around a page: the shared inbox filter (bar included) feeding the page. Test-only. */
export function ScopedInbox({ state, children, bar = true }: { state: ScoutState; children: ReactNode; bar?: boolean }) {
  const scope = useInboxFilterState(state.items.sources);
  return <InboxScopeProvider value={scope}>{bar && <InboxFilter />}{children}</InboxScopeProvider>;
}

/** Stores a selection the way the pane persists it, before the page mounts. */
export const storeInbox = (id: string) => localStorage.setItem(INBOX_FILTER_KEY, id);

/** The test state's two mail inboxes: LiveCase (`s-gmail-lc`, address luc@livecase.example) and Parent Association (`s-gmail-pa`, nickname "PA - Board"). */
export const LC = "s-gmail-lc";
export const PA = "s-gmail-pa";

export const bucketOn = (id: string, name: string, sourceIds: string[], over: Partial<Bucket> = {}): Bucket => ({
  id, name, code: name.slice(0, 2).toUpperCase(), workspaceId: null, enabled: true, priority: 10, trigger: "new_message", sourceIds,
  conditions: { match: "all", rules: [] }, steps: [], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, ...over,
});

/** The test state with exactly these live buckets (plus nothing else). */
export const withBuckets = (state: ScoutState, buckets: Bucket[]): ScoutState => ({ ...state, buckets: { ...state.buckets, buckets } });
