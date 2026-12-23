// Always-on, low-volume navigation / fetch timing. Pure and dependency-free except for an injectable sink.
// Events: `{ev:"nav_timing", surface, id, state, ms, ...meta}` (first report of each state per navigation) and
// `{ev:"fetch_timing", name, ms, ok, error?, ...meta, ...summary}`. The sinks in nav-timing-sinks.ts write them to the app logs.

export type NavState = "loading" | "content" | "empty" | "offline" | "error";
export type NavTimingEvent = { ev: string; [key: string]: unknown };
export type NavTimingSink = (event: NavTimingEvent) => void;

const RING_MAX = 200;
const ring: NavTimingEvent[] = [];
let sink: NavTimingSink = () => {};

type Nav = { startedAt: number; seen: Set<NavState>; closed: boolean };
const navs = new Map<string, Nav>();
const key = (surface: string, id: string | null) => `${surface}:${id}`;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function emit(event: NavTimingEvent) {
  ring.push(event);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  try { sink(event); } catch { /* diagnostics must never break the app */ }
}

export function setNavTimingSink(fn: NavTimingSink): void { sink = fn; }
export function navTimingEvents(): NavTimingEvent[] { return ring.slice(); }
/** Test hook. */
export function resetNavTimingForTests(): void { ring.length = 0; navs.clear(); sink = () => {}; }

(globalThis as { __freddaiNavTiming?: unknown }).__freddaiNavTiming = ring;

export function navStart(surface: string, id: string | null, _meta?: Record<string, unknown>): void {
  navs.set(key(surface, id), { startedAt: now(), seen: new Set(), closed: false });
}

export function navState(surface: string, id: string | null, state: NavState, meta?: Record<string, unknown>): void {
  const nav = navs.get(key(surface, id));
  if (!nav || nav.closed || nav.seen.has(state)) return;
  nav.seen.add(state);
  if (state === "content") nav.closed = true;
  emit({ ev: "nav_timing", surface, id, state, ms: Math.round(now() - nav.startedAt), ...meta });
}

export async function fetchTimed<T>(name: string, meta: Record<string, unknown>, run: () => Promise<T>, summarise?: (result: T) => Record<string, unknown>): Promise<T> {
  const t0 = now();
  let result: T;
  try {
    result = await run();
  } catch (error) {
    emit({ ev: "fetch_timing", name, ms: Math.round(now() - t0), ok: false, error: String(error instanceof Error ? error.message : error).slice(0, 200), ...meta });
    throw error;
  }
  let summary: Record<string, unknown> = {};
  try { summary = summarise?.(result) ?? {}; } catch { /* summary is best effort */ }
  emit({ ev: "fetch_timing", name, ms: Math.round(now() - t0), ok: true, ...meta, ...summary });
  return result;
}

/** One-off event (e.g. transcript_state) through the same sink and ring buffer. */
export function navTimingEmit(event: NavTimingEvent): void { emit(event); }

type TranscriptLike = { id: string; transcriptLoaded?: boolean; messages?: unknown[] };
/** Threads that held a loaded transcript (with messages) in `prev` but arrive with `transcriptLoaded === false` in `next`: emits one `transcript_state` event each. */
export function reportTranscriptRegressions(prev: readonly TranscriptLike[], next: readonly TranscriptLike[]): void {
  const held = new Set<string>();
  for (const s of prev) if (s.transcriptLoaded === true && (s.messages?.length ?? 0) > 0) held.add(s.id);
  if (!held.size) return;
  for (const s of next) if (held.has(s.id) && s.transcriptLoaded === false) emit({ ev: "transcript_state", id: s.id, from: "loaded", to: "not_loaded" });
}
