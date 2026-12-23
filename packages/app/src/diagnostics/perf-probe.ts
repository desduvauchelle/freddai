// Render-loop probe: finds what forces layout + compositing every frame. Enabled only by the flag file
// `<app root>/perf-probe.flag` (see apps/native/src-tauri/src/perf_probe.rs); one JSON summary goes to
// console.info and to native.log as `ev=perf_probe <json>`. Everything is best effort and restores the globals it wraps.

import { installScrollJankRecorder } from "./scroll-jank";

export const MAP_CAP = 200;
export const TOP_N = 15;
const OTHER = "(other)";

export type Counter = Map<string, number>;

/** Increment a capped counter: once `cap` distinct keys exist, new keys fold into "(other)". */
export function bump(map: Counter, key: string, by = 1, cap = MAP_CAP) {
  if (!map.has(key) && map.size >= cap) key = OTHER;
  map.set(key, (map.get(key) ?? 0) + by);
}

export function topN(map: Counter, n = TOP_N): Array<{ key: string; count: number }> {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, count]) => ({ key, count }));
}

type ElLike = { tagName?: string; id?: string; classList?: ArrayLike<string> & Iterable<string>; className?: unknown; parentElement?: ElLike | null; getAttribute?: (n: string) => string | null };

function own(el: ElLike): string {
  const tag = (el.tagName ?? "?").toLowerCase();
  const id = el.id ? `#${el.id}` : "";
  const classes = el.classList ? Array.from(el.classList).slice(0, 3).map(c => `.${c}`).join("") : "";
  return `${tag}${id}${classes}`;
}

const hasHandle = (el: ElLike) => (el.classList && el.classList.length > 0) || !!el.getAttribute?.("data-testid");

/** tag#id.c1.c2.c3, plus " < " the closest ancestor that has a class or data-testid. */
export function shortSelector(el: ElLike | null | undefined): string {
  if (!el) return "(none)";
  let out = own(el);
  const testid = el.getAttribute?.("data-testid");
  if (testid) out += `[data-testid=${testid}]`;
  let p = el.parentElement ?? null;
  while (p && !hasHandle(p)) p = p.parentElement ?? null;
  if (p) {
    const t = p.getAttribute?.("data-testid");
    out += ` < ${own(p)}${t ? `[data-testid=${t}]` : ""}`;
  }
  return out;
}

/** Selector for any Node (text nodes resolve to their parent element). */
export function nodeSelector(node: unknown): string {
  const n = node as { nodeType?: number; parentElement?: ElLike | null } | null;
  if (!n) return "(none)";
  if (n.nodeType === 1) return shortSelector(n as ElLike);
  if (n.nodeType === 9) return "#document";
  return n.parentElement ? shortSelector(n.parentElement) : "(detached)";
}

/** Top `limit` app frames of a stack, trimmed to `fn@file:line`. Skips this module and native code. */
export function callerOf(stack: string | undefined, limit = 2): string {
  if (!stack) return "(no stack)";
  const frames = stack.split("\n").map(l => l.trim()).filter(l => l && !/perf-probe/.test(l) && !/^Error\b/.test(l) && !/\[native code\]/.test(l));
  const trimmed = frames.slice(0, limit).map(f => {
    const [fn, loc = ""] = f.includes("@") ? [f.slice(0, f.indexOf("@")), f.slice(f.indexOf("@") + 1)] : ["", f.replace(/^at\s+/, "")];
    const m = /([^/\\()\s]+?)(?:\?[^:]*)?(:\d+)(?::\d+)?\)?$/.exec(loc);
    return `${fn || "(anon)"}@${m ? m[1] + m[2] : loc.slice(-40)}`;
  });
  return trimmed.length ? trimmed.join(" <- ") : "(no app frames)";
}

export function delayBucket(ms: unknown): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n <= 16) return "<=16ms";
  if (n <= 100) return "<=100ms";
  if (n <= 1000) return "<=1s";
  if (n <= 10000) return "<=10s";
  return ">10s";
}

export type AnimationEntry = { type: string; name: string; iterations: string; playState: string; target: string; count: number };

type AnimLike = {
  constructor?: { name?: string };
  animationName?: string;
  transitionProperty?: string;
  playState?: string;
  effect?: { target?: unknown; pseudoElement?: string | null; getComputedTiming?: () => { iterations?: number } } | null;
};

export function describeAnimation(a: AnimLike): Omit<AnimationEntry, "count"> {
  const ctor = a.constructor?.name ?? "";
  const type = ctor === "CSSAnimation" || ctor === "CSSTransition" ? ctor : ctor || "Animation";
  const name = a.animationName ?? a.transitionProperty ?? "(script)";
  let iterations = "?";
  try { const it = a.effect?.getComputedTiming?.().iterations; iterations = it === Infinity ? "Infinity" : String(it ?? "?"); } catch { /* ignore */ }
  const pseudo = a.effect?.pseudoElement ? `::${String(a.effect.pseudoElement).replace(/^::/, "")}` : "";
  const target = `${nodeSelector(a.effect?.target)}${pseudo ? ` (pseudo ${pseudo})` : ""}`;
  return { type, name, iterations, playState: a.playState ?? "?", target };
}

/** Group identical entries and count them; capped. */
export function groupAnimations(list: Array<Omit<AnimationEntry, "count">>, cap = MAP_CAP): AnimationEntry[] {
  const map = new Map<string, AnimationEntry>();
  for (const e of list) {
    const key = `${e.type}|${e.name}|${e.iterations}|${e.playState}|${e.target}`;
    const hit = map.get(key);
    if (hit) hit.count++;
    else if (map.size < cap) map.set(key, { ...e, count: 1 });
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

function runningAnimations(): AnimationEntry[] {
  try {
    const all = (document.getAnimations?.() ?? []) as unknown as AnimLike[];
    return groupAnimations(all.filter(a => a.playState === "running").map(describeAnimation));
  } catch (e) { return [{ type: "error", name: String(e), iterations: "", playState: "", target: "", count: 0 }]; }
}

function domStats(scanCap = 5000) {
  const out: Record<string, unknown> = {};
  try {
    const all = document.getElementsByTagName("*");
    out.elements = all.length;
    out.svg = document.getElementsByTagName("svg").length;
    out.canvas = document.getElementsByTagName("canvas").length;
    let willChange = 0, transform = 0, backdrop = 0, fixedSticky = 0, scrollers = 0;
    const n = Math.min(all.length, scanCap);
    for (let i = 0; i < n; i++) {
      const el = all[i] as HTMLElement;
      const cs = getComputedStyle(el);
      if (cs.willChange && cs.willChange !== "auto") willChange++;
      if (cs.transform && cs.transform !== "none") transform++;
      const bf = cs.getPropertyValue("backdrop-filter") || cs.getPropertyValue("-webkit-backdrop-filter");
      if (bf && bf !== "none") backdrop++;
      if (cs.position === "fixed" || cs.position === "sticky") fixedSticky++;
      if ((/(auto|scroll)/.test(cs.overflowY) || /(auto|scroll)/.test(cs.overflowX)) && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) scrollers++;
    }
    out.census = domCensus();
    Object.assign(out, { scanned: n, willChange, transform, backdropFilter: backdrop, fixedOrSticky: fixedSticky, scrollContainers: scrollers });
  } catch (e) { out.error = String(e); }
  return out;
}

/** Descendant element count of `el` (live collection length; one cheap pass). */
const descendants = (el: Element) => el.getElementsByTagName("*").length;

/** "tag.class1.class2", max 80 chars. */
function censusSelector(el: Element): string {
  const cls = Array.from(el.classList ?? []).slice(0, 2).map(c => `.${c}`).join("");
  return `${el.tagName.toLowerCase()}${cls}`.slice(0, 80);
}

const MESSAGE_ROW = ".chat-user, .chat-assistant";
const CENSUS_SUBTREES: Array<[string, string]> = [
  ["studioRight", ".studio-right"],
  ["studioOfficeBody", ".studio-office-body"],
  ["scoutHost", ".scout-host"],
  ["scoutParking", ".scout-parking"],
  ["threadList", ".thread-list"],
];

/** Where the DOM grew: element/svg counts for known subtrees, the inbox row count and the 6 largest top-level subtrees. */
export function domCensus(doc: Document = document): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  try {
    out.chatTranscripts = Array.from(doc.querySelectorAll(".chat-transcript")).slice(0, 10)
      .map(el => ({ el: descendants(el), svg: el.getElementsByTagName("svg").length, rows: el.querySelectorAll(MESSAGE_ROW).length }));
    for (const [key, sel] of CENSUS_SUBTREES) {
      const hits = Array.from(doc.querySelectorAll(sel));
      if (!hits.length) continue;
      out[key] = { instances: hits.length, el: hits.reduce((a, e) => a + descendants(e), 0), svg: hits.reduce((a, e) => a + e.getElementsByTagName("svg").length, 0) };
    }
    out.inboxRows = doc.querySelectorAll(".inb-row").length;
    const root = doc.getElementById("root") ?? doc.body;
    const sized: Array<{ sel: string; n: number }> = [];
    for (const child of Array.from(root.children)) {
      sized.push({ sel: censusSelector(child), n: descendants(child) });
      for (const g of Array.from(child.children)) sized.push({ sel: censusSelector(g), n: descendants(g) });
    }
    out.top = sized.sort((a, b) => b.n - a.n).slice(0, 6);
  } catch (e) { out.error = String(e); }
  return out;
}

function findScrollContainers(max = 10): HTMLElement[] {
  const found: HTMLElement[] = [];
  try {
    const all = document.getElementsByTagName("*");
    for (let i = 0; i < Math.min(all.length, 5000) && found.length < max; i++) {
      const el = all[i] as HTMLElement;
      if (el.scrollHeight <= el.clientHeight + 1 || el.clientHeight < 100) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy === "auto" || oy === "scroll") found.push(el);
    }
  } catch { /* ignore */ }
  return found;
}

export type PerfProbeOptions = {
  /** Current route/screen etc., added to the summary. */
  context?: () => Record<string, unknown>;
  /** Replaces the default console.info + native log sink (tests). */
  log?: (json: string) => void;
};

export function defaultLog(json: string) {
  console.info("perf_probe", json);
  try {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
    void import("@tauri-apps/api/core").then(({ invoke }) => invoke("perf_probe_log", { json })).catch(e => console.error("perf_probe.log_failed", e));
  } catch (e) { console.error("perf_probe.log_failed", e); }
}

let running = false;

export async function runPerfProbe(durationMs = 10000, opts: PerfProbeOptions = {}): Promise<Record<string, unknown> | null> {
  if (running) return null;
  running = true;
  const w = window as unknown as Record<string, any>;
  const origRaf = w.requestAnimationFrame as typeof requestAnimationFrame;
  const origSetTimeout = w.setTimeout as typeof setTimeout;
  const origSetInterval = w.setInterval as typeof setInterval;
  const rafCallers: Counter = new Map(), timeoutCallers: Counter = new Map(), intervalCallers: Counter = new Map();
  const mutTargets: Counter = new Map(), mutAttrs: Counter = new Map(), mutTypes: Counter = new Map();
  let rafScheduled = 0, ownFrames = 0, layoutChangedFrames = 0, mutations = 0;
  let observer: MutationObserver | null = null;
  const summary: Record<string, unknown> = { durationMs };
  const t0 = performance.now();
  try {
    summary.visibilityState = document.visibilityState;
    summary.hasFocus = document.hasFocus();
    try { Object.assign(summary, opts.context?.() ?? {}); } catch (e) { summary.contextError = String(e); }
    summary.animationsStart = runningAnimations();

    const caller = () => callerOf(new Error().stack);
    w.requestAnimationFrame = function (this: unknown, cb: FrameRequestCallback) { try { rafScheduled++; bump(rafCallers, caller()); } catch { /* ignore */ } return origRaf.call(window, cb); };
    const wrapTimer = (orig: any, counter: Counter) => function (this: unknown, handler: unknown, delay?: number, ...rest: unknown[]) {
      try { bump(counter, `${caller()} [${delayBucket(delay)}]`); } catch { /* ignore */ }
      return orig.call(window, handler, delay, ...rest);
    };
    w.setTimeout = wrapTimer(origSetTimeout, timeoutCallers);
    w.setInterval = wrapTimer(origSetInterval, intervalCallers);

    try {
      observer = new MutationObserver(records => {
        for (const r of records) {
          mutations++;
          bump(mutTypes, r.type);
          bump(mutTargets, nodeSelector(r.target));
          if (r.type === "attributes" && r.attributeName) bump(mutAttrs, r.attributeName);
        }
      });
      observer.observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
    } catch (e) { summary.mutationObserverError = String(e); }

    // Layout churn: own rAF loop (uses the original rAF so it is not counted as app rAF).
    const scrollers = findScrollContainers();
    const sig = () => `${document.documentElement.scrollHeight}|${scrollers.map(s => `${s.scrollHeight}x${s.clientHeight}`).join(",")}`;
    let last = sig();
    await new Promise<void>(resolve => {
      const tick = () => {
        ownFrames++;
        try { const s = sig(); if (s !== last) { layoutChangedFrames++; last = s; } } catch { /* ignore */ }
        if (performance.now() - t0 >= durationMs) resolve();
        else origRaf.call(window, tick);
      };
      origRaf.call(window, tick);
      origSetTimeout.call(window, resolve, durationMs + 2000); // rAF is throttled when hidden; never hang
    });

    observer?.disconnect(); observer = null;
    summary.elapsedMs = Math.round(performance.now() - t0);
    summary.animationsEnd = runningAnimations();
    summary.raf = { scheduled: rafScheduled, ownFramesObserved: ownFrames, layoutChangedFrames, scrollContainersTracked: scrollers.length, byCaller: topN(rafCallers) };
    summary.setTimeout = { total: sumOf(timeoutCallers), byCaller: topN(timeoutCallers) };
    summary.setInterval = { total: sumOf(intervalCallers), byCaller: topN(intervalCallers) };
    summary.mutations = { total: mutations, byType: topN(mutTypes), byTarget: topN(mutTargets), byAttribute: topN(mutAttrs) };
    summary.dom = domStats();
  } catch (e) {
    summary.error = String(e);
  } finally {
    w.requestAnimationFrame = origRaf; w.setTimeout = origSetTimeout; w.setInterval = origSetInterval;
    try { observer?.disconnect(); } catch { /* ignore */ }
    running = false;
  }
  try { (opts.log ?? defaultLog)(JSON.stringify(summary)); } catch (e) { console.error("perf_probe.log_failed", e); }
  return summary;
}

const sumOf = (m: Counter) => [...m.values()].reduce((a, b) => a + b, 0);

export const PERF_PROBE_FIRST_DELAY_MS = 60_000;
export const PERF_PROBE_INTERVAL_MS = 5 * 60_000;

/** One flag check at startup; with no flag file nothing else is scheduled. Returns a cleanup. */
export function startPerfProbeSchedule(context?: () => Record<string, unknown>): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopJank: (() => void) | undefined;
  const enabled = async () => {
    try { const { invoke, isTauri } = await import("@tauri-apps/api/core"); return isTauri() && (await invoke<boolean>("perf_probe_enabled")) === true; }
    catch { return false; }
  };
  const cycle = async () => {
    if (stopped) return;
    await runPerfProbe(10000, { context });
    if (stopped) return;
    timer = setTimeout(async () => { if (!stopped && await enabled()) void cycle(); }, PERF_PROBE_INTERVAL_MS);
  };
  void enabled().then(on => {
    if (!on || stopped) return;
    stopJank = installScrollJankRecorder({ log: defaultLog, context });
    timer = setTimeout(() => void cycle(), PERF_PROBE_FIRST_DELAY_MS);
  });
  return () => { stopped = true; if (timer) clearTimeout(timer); stopJank?.(); };
}
