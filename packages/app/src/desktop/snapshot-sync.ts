// Drives snapshot fetching: the host pushes `host://changed`, each event triggers one fetch. A slow safety poll
// catches missed pushes (and logs them), and while push is unavailable the old fast poll takes over.
export const PUSH_SAFETY_POLL_MS = 10_000;
export const FALLBACK_POLL_MS = 350;
export const PUSH_MISSED_GRACE_MS = 1_000;

/** What one fetch learned: whether the host reported a real change, and whether it started from a full resync. */
export type FetchOutcome = { revision: number; unchanged: boolean; full: boolean } | void;
type Listen = (event: string, handler: (payload: unknown) => void) => Promise<() => void>;

export type SnapshotSyncOptions = {
  /** Rejects when the fetch failed (retried at the fast rate). */
  fetch: () => Promise<FetchOutcome>;
  listen: Listen;
  isHidden?: () => boolean;
  /** Push stopped working (once per outage): the scheduler is polling every 350 ms until `onRecovered`. */
  onDegraded: (reason: string) => void;
  onRecovered: () => void;
};

export type SnapshotSync = { request: () => void; dispose: () => void };

export function startSnapshotSync(options: SnapshotSyncOptions): SnapshotSync {
  const { fetch, listen, onDegraded, onRecovered } = options;
  const hidden = options.isHidden ?? (() => typeof document !== "undefined" && document.hidden);
  let disposed = false;
  let degraded = false;
  let inFlight = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pushes = 0;
  let announced = 0;
  const unlisteners: Array<() => void> = [];

  function schedule(failed = false) {
    clearTimeout(timer);
    if (disposed || hidden()) return;
    // A failed fetch retries fast whatever the push state: nothing will announce a recovery of that request.
    timer = setTimeout(() => run(true), degraded || failed ? FALLBACK_POLL_MS : PUSH_SAFETY_POLL_MS);
  }
  function run(fromTimer = false) {
    if (disposed) return;
    if (inFlight) { again = true; return; }
    inFlight = true;
    clearTimeout(timer);
    const pushesBefore = pushes;
    const safetyPoll = fromTimer && !degraded;
    let failed = false;
    fetch().then(outcome => {
      if (!safetyPoll || !outcome || outcome.unchanged || outcome.full) return;
      // A change nobody announced. Give an in-flight push a moment to arrive before calling it missed.
      const { revision } = outcome;
      setTimeout(() => {
        if (!disposed && !degraded && pushes === pushesBefore) console.warn(JSON.stringify({ event: "snapshot.push_missed", revision, announced }));
      }, PUSH_MISSED_GRACE_MS);
    }, () => { failed = true; }).finally(() => {
      inFlight = false;
      if (disposed) return;
      if (again) { again = false; run(); } else schedule(failed);
    });
  }
  function degrade(reason: string) {
    if (degraded) return;
    degraded = true;
    console.warn(JSON.stringify({ event: "snapshot.push_degraded", reason }));
    onDegraded(reason);
    if (!inFlight) run(); else schedule();
  }
  function listenTo(event: string, handler: (payload: unknown) => void) {
    listen(event, handler).then(
      off => { if (disposed) off(); else unlisteners.push(off); },
      e => { console.error(JSON.stringify({ event: "snapshot.push_listen_failed", channel: event, error: String(e) })); degrade(`listen failed: ${String(e)}`); },
    );
  }

  listenTo("host://changed", payload => {
    pushes++;
    const revision = (payload as { revision?: number } | null)?.revision;
    if (typeof revision === "number") announced = Math.max(announced, revision);
    if (!hidden()) run();
  });
  listenTo("host://changes-unavailable", payload => degrade(String((payload as { reason?: string } | null)?.reason ?? "unknown")));
  listenTo("host://changes-available", () => {
    if (!degraded) return;
    degraded = false;
    onRecovered();
    run();
  });
  // Visible/focus: fetch now (the timer is not running while hidden).
  const resume = () => { if (!hidden()) run(); };
  document.addEventListener("visibilitychange", resume);
  window.addEventListener("focus", resume);
  run();

  return {
    request: () => run(),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      for (const off of unlisteners.splice(0)) off();
    },
  };
}
