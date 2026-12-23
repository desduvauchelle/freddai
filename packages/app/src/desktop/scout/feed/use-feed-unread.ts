import { useEffect, useState } from "react";
import type { FeedApi } from "./feed-api";

const POLL_MS = 60_000;

/** The unread Feed count for a tab label, for when the Feed page itself is not mounted. Polls the host's `unread` (all inboxes) while `enabled`;
 * `report` lets the mounted Feed page push its own fresher number. A failure is logged and keeps the last count: the badge is not worth a banner, and the Feed page itself shows load errors. */
export function useFeedUnread(api: FeedApi, enabled: boolean): [number, (n: number) => void] {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const run = () => { api.list({ limit: 1 }).then(p => { if (live && p.unread !== undefined) setN(p.unread); }).catch(e => console.error("scout-feed.unread_failed", { message: e instanceof Error ? e.message : String(e) })); };
    run();
    const t = setInterval(run, POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, [api, enabled]);
  return [n, setN];
}
