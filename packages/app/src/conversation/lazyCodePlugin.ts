import type { CodeHighlighterPlugin, HighlightOptions, HighlightResult, ThemeInput } from "@streamdown/code";

/**
 * Streamdown renders every code fence as plain monospace text first and only then asks the code plugin to highlight it.
 * Importing `@streamdown/code` eagerly pulls in shiki, and the first highlight of a language compiles its grammar on the
 * main thread (a ~1 s freeze on a phone). This plugin keeps shiki out of the critical path:
 *  - the shiki bundle is imported dynamically, only once a block is near the viewport;
 *  - blocks are highlighted one per idle slot, so no single task holds the thread for several blocks;
 *  - results are cached by (language, themes, code), so remounts and hydration never highlight twice;
 *  - a block that is still streaming (`isIncomplete`) is left plain until its fence closes.
 */

const themes: [ThemeInput, ThemeInput] = ["github-light", "github-dark"];
const CACHE_LIMIT = 300;
const cache = new Map<string, HighlightResult>();
const keyOf = (o: HighlightOptions) => `${o.language}\0${typeof o.themes[0] === "string" ? o.themes[0] : "custom"}\0${typeof o.themes[1] === "string" ? o.themes[1] : "custom"}\0${o.code}`;
const remember = (key: string, result: HighlightResult) => {
  cache.delete(key);
  cache.set(key, result);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
};

let realPlugin: Promise<CodeHighlighterPlugin> | undefined;
/** Test seam: replace the dynamic import. */
let loader: () => Promise<CodeHighlighterPlugin> = () => import("@streamdown/code").then(m => m.code);
const loadReal = () => (realPlugin ??= loader());

type Job = { key: string; options: HighlightOptions; callbacks: Set<(r: HighlightResult) => void>; queued?: boolean };
const queue: Job[] = [];
const jobs = new Map<string, Job>();
let running = false;

// While the user is scrolling or dragging, highlighting waits: compiling a grammar is a ~50-300 ms task and would drop frames.
const SCROLL_QUIET_MS = 160;
let lastInteraction = -Infinity, interactionBound = false;
const noteInteraction = () => { lastInteraction = performance.now(); };
function bindInteraction() {
  if (interactionBound || typeof window === "undefined") return;
  interactionBound = true;
  window.addEventListener("scroll", noteInteraction, { passive: true, capture: true });
  window.addEventListener("touchmove", noteInteraction, { passive: true, capture: true });
}
const whenIdle = (fn: () => void) => {
  bindInteraction();
  const run = () => {
    const wait = SCROLL_QUIET_MS - (performance.now() - lastInteraction);
    if (wait > 0) { setTimeout(run, wait); return; }
    fn();
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 600 });
  else setTimeout(run, 32); // Safari has no requestIdleCallback: yield a few frames instead.
};

function pump() {
  if (running || !queue.length) return;
  running = true;
  whenIdle(() => {
    const job = queue.shift();
    if (!job) { running = false; return; }
    const finish = () => { jobs.delete(job.key); running = false; pump(); };
    loadReal().then(real => {
      const done = (result: HighlightResult) => { remember(job.key, result); job.callbacks.forEach(cb => cb(result)); finish(); };
      const immediate = real.highlight(job.options, done);
      if (immediate) done(immediate);
    }, error => { console.error("code_highlight_load_failed", error); finish(); });
  });
}

export type LazyCodePlugin = CodeHighlighterPlugin & {
  /** Call once the owning message is near the viewport; queued blocks then start highlighting. */
  setNear(near: boolean): void;
};

export function createLazyCodePlugin(startNear = false): LazyCodePlugin {
  let near = startNear;
  let waiting: Job[] = [];
  const enqueue = (job: Job) => { if (job.queued) return; job.queued = true; queue.push(job); pump(); };
  return {
    name: "shiki",
    type: "code-highlighter",
    // Language support is decided by the real plugin when it runs; unknown languages fall back to plain text there.
    supportsLanguage: () => true,
    getSupportedLanguages: () => [],
    getThemes: () => themes,
    setNear(value) {
      if (value === near) return;
      near = value;
      if (near) { const pending = waiting; waiting = []; pending.forEach(enqueue); }
    },
    highlight(options, callback) {
      if (options.isIncomplete) return null;
      const key = keyOf(options);
      const hit = cache.get(key);
      if (hit) { remember(key, hit); return hit; }
      let job = jobs.get(key);
      if (job) { if (callback) job.callbacks.add(callback); if (near) enqueue(job); else if (!job.queued && !waiting.includes(job)) waiting.push(job); return null; }
      job = { key, options, callbacks: new Set(callback ? [callback] : []) };
      jobs.set(key, job);
      if (near) enqueue(job); else waiting.push(job);
      return null;
    },
  };
}

export const __testing = {
  reset() { cache.clear(); queue.length = 0; jobs.clear(); running = false; realPlugin = undefined; },
  setLoader(fn: () => Promise<CodeHighlighterPlugin>) { loader = fn; realPlugin = undefined; },
  cacheSize: () => cache.size,
};
