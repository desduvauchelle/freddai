/**
 * Navigation breadcrumbs and a render/request loop detector for the companion web layer.
 *
 * Every event goes to the console (`[nav]`, captured by the iOS JS log bridge in debug builds and by Safari's inspector)
 * and, when a sink is installed, to the Mac's native.log through the rate-limited `client_log` operation
 * (`companion.client event=nav ...`, `event=perf.loop ...`). Ids and enum-like values only, never message text.
 */
export type NavSink = (event: string, detail: Record<string, unknown>) => void;

/** Renders of MobileApp per second above which a loop is reported. */
export const RENDER_LOOP_PER_SECOND = 20;
/** Requests of one polled operation per second above which a loop is reported (normal polling is ~0.6/s for day_summary). */
export const REQUEST_LOOP_PER_SECOND = 3;
/** Operations whose request rate is watched. */
export const WATCHED_OPERATIONS = ['day_summary', 'commander_state', 'commander_proposals', 'vanity_stats', 'snapshot'] as const;
const LOOP_REPORT_EVERY_MS = 10_000;

export function createNavDiagnostics(now: () => number = Date.now) {
  let sink: NavSink | undefined;
  let seq = 0;
  let lastNav: Record<string, unknown> = {};
  let window = { start: 0, renders: 0, requests: {} as Record<string, number> };
  // A single hot second is normal (mount, a navigation burst); a loop keeps the next second hot too.
  let previousHot = false;
  let lastLoopAt = -Infinity;
  const emit = (event: string, detail: Record<string, unknown>) => {
    const line = { seq: ++seq, t: now(), ...detail };
    try { console.info(`[${event}]`, JSON.stringify(line)); } catch { /* console is best effort */ }
    try { sink?.(event, line); } catch (e) { console.error('[nav] sink failed', e); }
  };
  const tick = () => {
    const t = now();
    if (t - window.start >= 1000) { previousHot = t - window.start < 2000 && isHot(); window = { start: t, renders: 0, requests: {} }; }
  };
  const isHot = () => window.renders > RENDER_LOOP_PER_SECOND || Object.entries(window.requests).some(([op, n]) => n > REQUEST_LOOP_PER_SECOND && (WATCHED_OPERATIONS as readonly string[]).includes(op));
  const check = () => {
    if (!previousHot || !isHot() || now() - lastLoopAt < LOOP_REPORT_EVERY_MS) return;
    lastLoopAt = now();
    emit('perf.loop', { renders: window.renders, requests: { ...window.requests }, windowMs: now() - window.start, nav: lastNav });
  };
  return {
    setSink(next: NavSink | undefined) { sink = next; },
    /** A navigation state change or a native shell event. `kind` names what happened (state, mode, dashboardAction, navBack, ...). */
    nav(kind: string, detail: Record<string, unknown> = {}) {
      if (kind === 'state') lastNav = detail;
      emit('nav', { kind, ...detail });
    },
    /** Called on every MobileApp render. */
    render() { tick(); window.renders++; check(); },
    /** Called for every request the companion client issues (`operation` for composer ops, or the route name). */
    request(operation: string) { tick(); window.requests[operation] = (window.requests[operation] ?? 0) + 1; check(); },
    /** Test helper. */
    reset() { seq = 0; lastNav = {}; window = { start: 0, renders: 0, requests: {} }; previousHot = false; lastLoopAt = -Infinity; sink = undefined; },
  };
}

/** The app-wide instance: clients report requests here; MobileApp reports renders and navigation. */
export const navDiagnostics = createNavDiagnostics();
