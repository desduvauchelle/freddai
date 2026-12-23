import { useEffect, useRef } from "react";

/** How long a private thread must stay out of the open set before it is deleted. Absorbs transient empty states during boot, refresh and pane re-layout. */
export const PRIVATE_PURGE_GRACE_MS = 1000;

type PrivateCandidate = { id: string; private?: boolean };

/**
 * A private (incognito) thread is deleted for good when it is no longer open: the conversation or pane closed, the sheet closed,
 * or another thread took its slot. Safety rules: nothing happens before the snapshot has loaded; a thread must stay closed for the
 * whole grace period (it is cancelled if the id reappears); each id is purged at most once; a failing purge is reported to `onError`, never swallowed.
 */
export function usePrivateThreadPurge({ openIds, sessions, loaded, purge, onError, graceMs = PRIVATE_PURGE_GRACE_MS }: {
  openIds: readonly string[];
  sessions: readonly PrivateCandidate[];
  loaded: boolean;
  purge: (id: string) => Promise<void>;
  onError: (id: string, error: unknown) => void;
  graceMs?: number;
}): { /** Deletes a private thread right now (the "Discard private thread" action). Still at most once per id. */ discard: (id: string) => void } {
  const latest = useRef({ openIds, sessions, purge, onError });
  latest.current = { openIds, sessions, purge, onError };
  /** Private ids seen open since the snapshot loaded: only these can be purged. */
  const tracked = useRef(new Set<string>());
  const purged = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const openKey = openIds.join("\u0000");
  const privateKey = sessions.filter(s => s.private).map(s => s.id).join("\u0000");

  useEffect(() => {
    if (!loaded) return;
    const open = new Set(openIds);
    for (const s of sessions) if (s.private && open.has(s.id) && !purged.current.has(s.id)) tracked.current.add(s.id);
    for (const id of tracked.current) {
      if (open.has(id)) {
        const timer = timers.current.get(id);
        if (timer !== undefined) { clearTimeout(timer); timers.current.delete(id); }
        continue;
      }
      if (timers.current.has(id) || purged.current.has(id)) continue;
      timers.current.set(id, setTimeout(() => {
        timers.current.delete(id);
        const now = latest.current;
        if (now.openIds.includes(id) || purged.current.has(id)) return;
        // Already gone from the host: nothing to delete.
        if (!now.sessions.some(s => s.id === id && s.private)) { tracked.current.delete(id); return; }
        purged.current.add(id);
        tracked.current.delete(id);
        now.purge(id).catch(error => now.onError(id, error));
      }, graceMs));
    }
  }, [loaded, openKey, privateKey, graceMs]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); timers.current.clear(); }, []);

  const discard = useRef((id: string) => {
    if (purged.current.has(id)) return;
    const timer = timers.current.get(id);
    if (timer !== undefined) { clearTimeout(timer); timers.current.delete(id); }
    purged.current.add(id);
    tracked.current.delete(id);
    latest.current.purge(id).catch(error => latest.current.onError(id, error));
  }).current;
  return { discard };
}
