// Scroll-jank recorder: part of the opt-in perf probe (installed only after the flag-file check passes).
// A "scroll session" starts on the first scroll event and ends SESSION_END_MS after the last; a rAF loop records
// frame gaps only while a session is open. Janky sessions are reported through the probe's own sink as `kind: "scroll_jank"`.

export const SESSION_END_MS = 250;
export const JANK_GAP_MS = 100;
export const SLOW_GAP_MS = 50;
export const SLOW_GAP_COUNT = 3;
export const MAX_GAPS_REPORTED = 20;
export const MIN_REPORT_INTERVAL_MS = 10_000;
export const MAX_REPORTS_PER_HOUR = 30;

export type JankClock = {
  now: () => number;
  raf: (cb: () => void) => number;
  caf: (id: number) => void;
  setTimeout: (cb: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
};

export type ScrollJankOptions = {
  log: (json: string) => void;
  /** Route / selectedThread etc., same callback the probe summary uses. */
  context?: () => Record<string, unknown>;
  clock?: Partial<JankClock>;
};

const realClock = (): JankClock => ({
  now: () => performance.now(),
  raf: cb => window.requestAnimationFrame(cb),
  caf: id => window.cancelAnimationFrame(id),
  setTimeout: (cb, ms) => window.setTimeout(cb, ms),
  clearTimeout: id => window.clearTimeout(id as number),
});

function scrollerOf(target: EventTarget | null): HTMLElement | null {
  if (!target) return null;
  const n = target as Node;
  if (n.nodeType === 9) return (n as Document).scrollingElement as HTMLElement | null ?? document.documentElement;
  return n.nodeType === 1 ? (n as HTMLElement) : null;
}

function describe(el: HTMLElement | null): string {
  if (!el) return "(none)";
  const cls = el.classList ? Array.from(el.classList).slice(0, 4).map(c => `.${c}`).join("") : "";
  return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls}`.slice(0, 120);
}

type Session = {
  t0: number; last: number; scroller: HTMLElement | null; frames: number; maxGap: number; slow: number;
  gaps: Array<[number, number]>; top: { start: number; end: number; min: number; max: number }; raf: number | null; timer: unknown;
};

/** Install one passive capture scroll listener on document. Returns a cleanup that removes it and stops everything. */
export function installScrollJankRecorder(opts: ScrollJankOptions): () => void {
  const clock = { ...realClock(), ...opts.clock } as JankClock;
  let s: Session | null = null;
  let lastReportAt = -Infinity;
  const reportTimes: number[] = [];

  const sampleTop = (sess: Session) => {
    const t = sess.scroller?.scrollTop ?? 0;
    sess.top.end = t;
    if (t < sess.top.min) sess.top.min = t;
    if (t > sess.top.max) sess.top.max = t;
  };

  const frame = () => {
    const sess = s;
    if (!sess) return;
    const t = clock.now();
    const gap = t - sess.last;
    sess.last = t;
    sess.frames++;
    if (gap > sess.maxGap) sess.maxGap = gap;
    if (gap >= SLOW_GAP_MS) {
      sess.slow++;
      if (sess.gaps.length < MAX_GAPS_REPORTED) sess.gaps.push([Math.round(t - gap - sess.t0), Math.round(gap)]);
    }
    sampleTop(sess);
    sess.raf = clock.raf(frame);
  };

  const finish = () => {
    const sess = s;
    s = null;
    if (!sess) return;
    if (sess.raf != null) clock.caf(sess.raf);
    sampleTop(sess);
    try {
      if (!(sess.maxGap >= JANK_GAP_MS || sess.slow >= SLOW_GAP_COUNT)) return;
      const now = clock.now();
      while (reportTimes.length && now - reportTimes[0] > 3_600_000) reportTimes.shift();
      if (now - lastReportAt < MIN_REPORT_INTERVAL_MS || reportTimes.length >= MAX_REPORTS_PER_HOUR) return;
      lastReportAt = now;
      reportTimes.push(now);
      let animations = -1;
      try { animations = document.getAnimations?.().length ?? -1; } catch { /* ignore */ }
      const payload: Record<string, unknown> = {
        kind: "scroll_jank",
        scroller: describe(sess.scroller),
        durationMs: Math.round(sess.last - sess.t0),
        scrollTop: sess.top,
        scrollHeight: sess.scroller?.scrollHeight ?? 0,
        clientHeight: sess.scroller?.clientHeight ?? 0,
        frames: sess.frames,
        gaps: sess.gaps,
        slowGapCount: sess.slow,
        maxGap: Math.round(sess.maxGap),
        dom: { elements: document.getElementsByTagName("*").length },
        animations,
        callRibbonPresent: !!document.querySelector(".call-ribbon"),
      };
      try { Object.assign(payload, opts.context?.() ?? {}); } catch (e) { payload.contextError = String(e); }
      opts.log(JSON.stringify(payload));
    } catch (e) { console.error("perf_probe.scroll_jank_failed", e); }
  };

  const onScroll = (e: Event) => {
    try {
      if (!s) {
        const t = clock.now();
        const scroller = scrollerOf(e.target);
        const top = scroller?.scrollTop ?? 0;
        s = { t0: t, last: t, scroller, frames: 0, maxGap: 0, slow: 0, gaps: [], top: { start: top, end: top, min: top, max: top }, raf: null, timer: null };
        s.raf = clock.raf(frame);
      } else if (e.target === s.scroller || (s.scroller && e.target && (e.target as Node).nodeType === 9)) sampleTop(s);
      if (s.timer != null) clock.clearTimeout(s.timer);
      s.timer = clock.setTimeout(finish, SESSION_END_MS);
    } catch (err) { console.error("perf_probe.scroll_listener_failed", err); }
  };

  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  return () => {
    document.removeEventListener("scroll", onScroll, { capture: true } as EventListenerOptions);
    if (s) { if (s.raf != null) clock.caf(s.raf); if (s.timer != null) clock.clearTimeout(s.timer); s = null; }
  };
}
