import { scoutInvoke } from "../scout-invoke";
import type { FeedPage } from "./feed-model";

export const FEED_PAGE_SIZE = 20;

export interface FeedApi {
  /** `account`: keep only the posts of that mail address; the host filters BEFORE paging, so `nextBefore` pages the filtered list. */
  list(args: { limit?: number; before?: string; account?: string }): Promise<FeedPage>;
}

/** Host client for `scout_feed_list` (newest first; `nextBefore` pages back). Errors reach the caller with the host's own text. */
export const hostFeedApi: FeedApi = {
  list: ({ limit = FEED_PAGE_SIZE, before, account }) => scoutInvoke<FeedPage>("scout_feed_list", { params: { limit, ...(before ? { before } : {}), ...(account ? { account } : {}) } }),
};
