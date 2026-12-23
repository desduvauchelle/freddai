// Scroll-repro measurement probe. Classic script, idempotent. Injected at document start by the Swift runner (WKUserScript)
// and also loaded by fixture.html so the fixture can be debugged in any browser. Measures only; changes no app behaviour,
// except the explicit runtime switches in window.__probeSwitches (noScrollWrites, noAnimations).
(() => {
  if (window.__probe) return;
  const q = new URLSearchParams(location.search);
  const now = () => performance.now();
  const P = window.__probe = {
    errors: [],            // console.error, window.onerror, unhandledrejection, failed fetch/XHR, failed IPC
    warnings: [],          // console.warn (kept separate, still reported)
    unmockedIpc: {},       // IPC commands the fixture did not know (returned null)
    ipcCounts: {},
    counters: {},
    measuring: false,
  };
  const trunc = s => String(s).length > 600 ? String(s).slice(0, 600) + '…' : String(s);
  const safe = v => { try { if (v instanceof Error) return v.stack || v.message; if (typeof v === 'object') return JSON.stringify(v); return String(v); } catch { return '[unserialisable]'; } };
  P.error = (kind, detail) => { if (P.errors.length < 200) P.errors.push({ t: Math.round(now()), kind, detail: trunc(detail) }); };
  const origError = console.error.bind(console), origWarn = console.warn.bind(console);
  console.error = (...a) => { P.error('console.error', a.map(safe).join(' ')); origError(...a); };
  console.warn = (...a) => { if (P.warnings.length < 200) P.warnings.push({ t: Math.round(now()), detail: trunc(a.map(safe).join(' ')) }); origWarn(...a); };
  addEventListener('error', e => P.error('window.onerror', `${e.message} @ ${e.filename}:${e.lineno}`));
  addEventListener('unhandledrejection', e => P.error('unhandledrejection', safe(e.reason)));
  const origFetch = window.fetch;
  if (origFetch) window.fetch = function (...a) {
    return origFetch.apply(this, a).then(r => { if (!r.ok) P.error('fetch.status', `${r.status} ${trunc(safe(a[0] && a[0].url || a[0]))}`); return r; },
      err => { P.error('fetch.failed', `${trunc(safe(a[0] && a[0].url || a[0]))}: ${safe(err)}`); throw err; });
  };
  const xo = XMLHttpRequest.prototype.open, xs = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u, ...r) { this.__u = u; return xo.call(this, m, u, ...r); };
  XMLHttpRequest.prototype.send = function (...a) { this.addEventListener('loadend', () => { if (this.status === 0 || this.status >= 400) P.error('xhr.failed', `${this.status} ${this.__u}`); }); return xs.apply(this, a); };

  // ---- round 2: timeline of everything that can occupy the main thread, with timestamps ----
  const rawST = window.setTimeout.bind(window);
  const TL = P.timeline = [];                       // [start, end, kind, name, extra]
  const site = skip => { const fr = (new Error().stack || '').split('\n').slice(1).filter(l => !/probe\.js|user-script|@\[native code\]|^\s*$/.test(l)); const f = (fr[skip || 0] || fr[0] || '?').trim().replace(/\?t=\d+/g, '').replace(/^(.*)@.*\/(src\/[^)]*|[^/]*)$/, '$1@$2').replace(/^.*\/(src\/[^)]*|[^/]*)$/, '$1'); return f.slice(0, 120); };
  P.tl = (kind, name, dur = 0, extra) => { if (P.measuring && TL.length < 60000) { const t = now(); TL.push([t - dur, t, kind, name, extra]); } };
  const timed = (kind, name, fn, thisArg, argv) => { const t0 = now(); try { return fn.apply(thisArg, argv); } finally { const d = now() - t0; if (P.measuring && TL.length < 60000) TL.push([t0, t0 + d, kind, name]); } };
  const MO0 = window.MutationObserver, RO0 = window.ResizeObserver;
  P.MO0 = MO0;
  const obsAgg = P.observers = {};                  // site -> {n, ms}
  const wrapObs = (Ctor, kind) => { if (!Ctor) return; const W = function (cb, ...r) { const st = site(); return new Ctor(function (...a) { const t0 = now(); try { return cb.apply(this, a); } finally { const d = now() - t0; if (P.measuring) { const o = obsAgg[kind + ' ' + st] = obsAgg[kind + ' ' + st] || { n: 0, ms: 0, records: 0 }; o.n++; o.ms += d; o.records += (a[0] && a[0].length) || 0; if (TL.length < 60000) TL.push([t0, t0 + d, kind, st]); } } }, ...r); }; W.prototype = Ctor.prototype; window[kind === 'mo' ? 'MutationObserver' : 'ResizeObserver'] = W; };
  wrapObs(MO0, 'mo'); wrapObs(RO0, 'ro');
  const timerAgg = P.timers = {};                   // site -> {n, ms}
  for (const fn of ['setTimeout', 'setInterval']) {
    const o = window[fn].bind(window);
    window[fn] = (cb, ms, ...r) => { if (typeof cb !== 'function') return o(cb, ms, ...r); const st = site(); return o(function (...a) { const t0 = now(); try { return cb.apply(this, a); } finally { const d = now() - t0; if (P.measuring) { const k = fn + ' ' + st; const g = timerAgg[k] = timerAgg[k] || { n: 0, ms: 0, delay: ms }; g.n++; g.ms += d; if (TL.length < 60000) TL.push([t0, t0 + d, 'timer', k]); } } }, ms, ...r); };
  }
  // forced layout / style reads: count, total ms, per-site; stacks sampled only for reads that were slow
  const layoutAgg = P.layout = { calls: 0, ms: 0, slow: 0, bySite: {}, byApi: {} };
  const wrapGet = (proto, prop, label) => { const d = Object.getOwnPropertyDescriptor(proto, prop); if (!d || !d.get) return; const g = d.get; Object.defineProperty(proto, prop, { ...d, get() { if (!P.measuring) return g.call(this); const t0 = now(); const v = g.call(this); const dur = now() - t0; layoutAgg.calls++; layoutAgg.ms += dur; const a = layoutAgg.byApi[label] = layoutAgg.byApi[label] || { n: 0, ms: 0 }; a.n++; a.ms += dur; if (dur > 0.3) { layoutAgg.slow++; const st = site(); const b = layoutAgg.bySite[label + ' ' + st] = layoutAgg.bySite[label + ' ' + st] || { n: 0, ms: 0 }; b.n++; b.ms += dur; if (dur > 2 && TL.length < 60000) TL.push([t0, t0 + dur, 'layout', label + ' ' + st]); } return v; } }); };
  for (const pr of ['scrollHeight', 'scrollWidth', 'clientHeight', 'clientWidth']) wrapGet(Element.prototype, pr, pr);
  for (const pr of ['offsetHeight', 'offsetWidth', 'offsetTop', 'offsetLeft']) wrapGet(HTMLElement.prototype, pr, pr);
  wrapGet(Element.prototype, 'scrollTop', 'scrollTop(get)');
  { const o = Element.prototype.getBoundingClientRect; Element.prototype.getBoundingClientRect = function () { if (!P.measuring) return o.call(this); const t0 = now(); const v = o.call(this); const dur = now() - t0; layoutAgg.calls++; layoutAgg.ms += dur; const a = layoutAgg.byApi.getBoundingClientRect = layoutAgg.byApi.getBoundingClientRect || { n: 0, ms: 0 }; a.n++; a.ms += dur; if (dur > 0.3) { layoutAgg.slow++; const st = site(); const b = layoutAgg.bySite['gBCR ' + st] = layoutAgg.bySite['gBCR ' + st] || { n: 0, ms: 0 }; b.n++; b.ms += dur; if (dur > 2 && TL.length < 60000) TL.push([t0, t0 + dur, 'layout', 'gBCR ' + st]); } return v; }; }
  { const o = window.getComputedStyle; window.getComputedStyle = function (...a) { const r = o.apply(this, a); return r; }; }

  // ---- runtime switches (set before app boot, from the query string; no source edits) ----
  const switches = P.switches = { noScrollWrites: q.get('noscrollwrites') === '1', noAnimations: q.get('noanim') === '1', noRafCanvas: q.get('norafcanvas') === '1' };
  if (switches.noAnimations) {
    const st = document.createElement('style');
    st.textContent = '*,*::before,*::after{animation:none !important;transition:none !important}';
    (document.head || document.documentElement).appendChild(st);
  }

  // ---- programmatic scroll writes: patch the scrollTop setter on Element.prototype, sample stacks ----
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  const writes = P.scrollWrites = { total: 0, blocked: 0, byTarget: {}, stacks: {} };
  const label = el => el === document.scrollingElement ? 'document' : (el.className && typeof el.className === 'string' ? '.' + el.className.split(/\s+/).filter(Boolean).slice(0, 2).join('.') : el.tagName.toLowerCase());
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true, enumerable: desc.enumerable, get: desc.get,
    set(v) {
      if (P.measuring) {
        writes.total++;
        const l = label(this); writes.byTarget[l] = (writes.byTarget[l] || 0) + 1;
        const frames = (new Error().stack || '').split('\n').slice(1).filter(f => !/probe\.js/.test(f)).slice(0, 3).map(f => f.trim().replace(/\?t=\d+/g, '').replace(/^.*\/(src\/[^)]*|[^/]*)$/, '$1').slice(0, 120)).join(' < ');
        if (Object.keys(writes.stacks).length < 12 || writes.stacks[frames] !== undefined) writes.stacks[frames] = (writes.stacks[frames] || 0) + 1;
      }
      if (switches.noScrollWrites) { if (P.measuring) writes.blocked++; return; }
      return desc.set.call(this, v);
    },
  });
  for (const fn of ['scrollTo', 'scrollBy', 'scrollIntoView']) {
    const o = Element.prototype[fn];
    if (!o) continue;
    Element.prototype[fn] = function (...a) { if (P.measuring) { writes[fn] = (writes[fn] || 0) + 1; } if (switches.noScrollWrites) return; return o.apply(this, a); };
  }

  // ---- rAF callers (the live probe saw one caller making 368-982 calls/10s) ----
  const rafCallers = P.rafCallers = {}; P.rafBySite = {};
  const origRaf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = cb => {
    if (P.measuring) {
      const f = (new Error().stack || '').split('\n').slice(1).filter(l => !/probe\.js|user-script/.test(l))[0] || '?';
      const k = f.trim().replace(/\?t=\d+/g, '').replace(/^.*\/(src\/[^)]*|[^/]*)$/, '$1').slice(0, 110);
      rafCallers[k] = (rafCallers[k] || 0) + 1;
      var siteKey = k;
    }
    return origRaf(function (ts) { const t0 = now(); try { return cb.call(this, ts); } finally { const d = now() - t0; if (P.measuring) { if (siteKey) { const g = P.rafBySite[siteKey] = P.rafBySite[siteKey] || { n: 0, ms: 0 }; g.n++; g.ms += d; } if (d > 0.5 && TL.length < 60000) TL.push([t0, t0 + d, 'raf-cb', siteKey || '']); } } });
  };
  P.rawRaf = origRaf;

  // ---- React DevTools hook: commit counts + which components rendered (set BEFORE react-dom loads) ----
  const renders = P.react = { commits: 0, renderedFibers: 0, byName: {}, commitDurations: [], lastCommitAt: 0, activeSince: 0, sanity: null };
  const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__ || {};
  hook.renderers = hook.renderers || new Map();
  hook.supportsFiber = true;
  hook.isDisabled = false;
  let nextId = 1;
  const origInject = hook.inject;
  hook.inject = function (r) { const id = origInject ? origInject.call(this, r) : nextId++; hook.renderers.set(id, r); return id; };
  hook.checkDCE = hook.checkDCE || (() => {});
  hook.onCommitFiberUnmount = hook.onCommitFiberUnmount || (() => {});
  hook.onPostCommitFiberRoot = hook.onPostCommitFiberRoot || (() => {});
  hook.onScheduleFiberRoot = hook.onScheduleFiberRoot || (() => {});
  const nameOf = f => { const t = f.type; if (!t) return null; if (typeof t === 'function') return t.displayName || t.name || 'anon'; if (t.displayName) return t.displayName; const inner = t.render || t.type; return inner ? (inner.displayName || inner.name || 'anon') : null; };
  const prevCommit = hook.onCommitFiberRoot;
  P.execByName = {};
  const commits = P.commits = [];                 // per commit: {t, renderMs, fibers, top, trigger}
  const watch = new Set(['ScoutApp', 'InflowInbox', 'ScoutPane', 'DesktopWorkspace', 'HomeView', 'StudioHome', 'ConversationPane', 'ThreadTranscript', 'ProjectTile']);
  const changes = P.changes = {};                 // component -> {n, props:{key:n}, hooks:{"i:type:summary":n}}
  const tilesPerHome = P.tilesPerHome = [];
  const summ = v => { try { if (v === null) return 'null'; const t = typeof v; if (t === 'number' || t === 'boolean') return `${t}:${String(v).slice(0, 14)}`; if (t === 'string') return `str(${v.length})`; if (Array.isArray(v)) return `array(${v.length})`; if (t === 'object') return 'object{' + Object.keys(v).slice(0, 4).join(',') + '}'; return t; } catch { return '?'; } };
  hook.onCommitFiberRoot = function (id, root, ...rest) {
    const t0 = now();
    if (P.measuring) {
      renders.commits++;
      const since = renders.lastCommitAt;
      let seen = 0, sample = null, maxDur = 0, fibers = 0, tiles = 0, homes = 0;
      const local = {};
      const stack = [root.current];
      while (stack.length) {
        const f = stack.pop();
        if (f.sibling) stack.push(f.sibling);
        if (f.child) stack.push(f.child);
        if (f.tag === 0 || f.tag === 11 || f.tag === 14 || f.tag === 15) {
          seen++;
          if (sample === null) sample = f.actualStartTime;
          if (f.actualStartTime > since) {
            renders.renderedFibers++; fibers++; const did = (f.flags & 1) === 1;
            if (f.actualDuration > maxDur) maxDur = f.actualDuration;
            const n = nameOf(f);
            if (n) {
              renders.byName[n] = (renders.byName[n] || 0) + 1; local[n] = (local[n] || 0) + 1; if (did) P.execByName[n] = (P.execByName[n] || 0) + 1;
              if (n === 'ProjectTile') tiles++; if (n === 'HomeView') homes++;
              if (did && watch.has(n) && f.alternate) {
                const c = changes[n] = changes[n] || { n: 0, props: {}, hooks: {} };
                c.n++;
                const a = f.alternate.memoizedProps || {}, b = f.memoizedProps || {};
                for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!Object.is(a[k], b[k])) c.props[k] = (c.props[k] || 0) + 1;
                if (n !== 'ProjectTile' && f.tag === 0) {
                  let x = f.memoizedState, y = f.alternate.memoizedState, i = 0; const types = (f._debugHookTypes || []).filter(t => t !== 'useContext' && t !== 'use');
                  while (x && y && i < 400) {
                    const ty = types[i] || '?';
                    if ((ty === 'useState' || ty === 'useReducer' || ty === 'useSyncExternalStore' || ty === 'useMemo' || ty === 'useCallback') && !Object.is(x.memoizedState, y.memoizedState)) { const key = `${i}:${ty}:${summ(x.memoizedState)}`; c.hooks[key] = (c.hooks[key] || 0) + 1; }
                    x = x.next; y = y.next; i++;
                  }
                }
              }
            }
          }
        }
      }
      if (homes) tilesPerHome.push(+(tiles / homes).toFixed(1));
      renders.maxActual = (renders.maxActual || 0) + maxDur;
      const top = Object.entries(local).sort((x, y) => y[1] - x[1]).slice(0, 6);
      // trigger: the most recent ipc/emit/timer/raf/observer entry that ended before this commit's render began
      const startOfRender = t0 - maxDur;
      let trig = null;
      for (let i = TL.length - 1; i >= 0 && i > TL.length - 600; i--) { const e = TL[i]; if (e[2] === 'commit' || e[2] === 'layout') continue; if (e[1] <= t0 + 1 && t0 - e[1] < 150) { trig = `${e[2]}:${String(e[3]).slice(0, 80)}`; break; } }
      if (commits.length < 4000) commits.push({ t: +t0.toFixed(1), renderMs: +maxDur.toFixed(2), fibers, top, trigger: trig });
      if (TL.length < 60000) TL.push([startOfRender, t0, 'commit', top.map(x => x[0] + '×' + x[1]).slice(0, 3).join(' ')]);
      if (!renders.sanity) renders.sanity = { sampleActualStartTime: sample, nowMs: Math.round(now()), seenComposites: seen, rootActualDuration: root.current.actualDuration };
      renders.commitDurations.push(+(now() - t0).toFixed(2));
    }
    renders.lastCommitAt = now();
    return prevCommit ? prevCommit.call(this, id, root, ...rest) : undefined;
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;

  // ---- DOM mutation counters (document-wide, keyed by target) ----
  const mut = P.mutations = { total: 0, transcript: 0, byTarget: {}, attrNames: {} };
  let moDoc = null;
  P.startMutations = () => {
    moDoc && moDoc.disconnect();
    moDoc = new MO0(records => {
      if (!P.measuring) return;
      for (const r of records) {
        mut.total++;
        const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (t && t.closest && t.closest('.chat-transcript')) mut.transcript++;
        if (t && t.closest && t.closest('.scout-pane-root')) { mut.scout++; if (r.type === 'attributes') mut.scoutAttr++; if (t.classList && (t.classList.contains('inb-check') || t.classList.contains('inb-switch') || t.classList.contains('inb-find-input'))) mut.inbCheck++; }
        const k = t ? `${t.tagName.toLowerCase()}${typeof t.className === 'string' && t.className ? '.' + t.className.split(/\s+/)[0] : ''}:${r.type}${r.attributeName ? ':' + r.attributeName : ''}` : '?';
        mut.byTarget[k] = (mut.byTarget[k] || 0) + 1;
      }
    });
    moDoc.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  };

  // ---- frame timing + main-thread stall detection ----
  const rafDeltas = [], stalls = [], rafStamps = [];
  let rafLast = 0, rafOn = false, msgOn = false;
  const rafTick = t => {
    if (!rafOn) return;
    const tn = now();
    if (rafLast) { rafDeltas.push(tn - rafLast); rafStamps.push([rafLast, tn]); }
    rafLast = tn;
    for (const s of P.scrollerSamplers) s();
    origRaf(rafTick);
  };
  P.scrollerSamplers = [];
  const ch = new MessageChannel();
  let msgLast = 0;
  ch.port1.onmessage = () => {
    if (!msgOn) return;
    const t = now();
    if (msgLast && t - msgLast > 40) stalls.push({ at: Math.round(t), gap: Math.round(t - msgLast) });
    msgLast = t;
    rawST(() => ch.port2.postMessage(0), 4);
  };
  const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(2); };
  const summary = a => ({ n: a.length, p50: pct(a, .5), p95: pct(a, .95), p99: pct(a, .99), max: a.length ? +Math.max(...a).toFixed(2) : null, over50: a.filter(x => x > 50).length, over100: a.filter(x => x > 100).length });

  // idle throttle check: rAF rate over `ms` without measuring
  P.throttleCheck = ms => new Promise(res => {
    let n = 0; const t0 = now();
    const tick = () => { n++; if (now() - t0 < ms) origRaf(tick); else res({ rafHz: +(n / ((now() - t0) / 1000)).toFixed(1), visibilityState: document.visibilityState, hidden: document.hidden, hasFocus: document.hasFocus() }); };
    origRaf(tick);
  });

  // scroller sampling: track min/max scrollTop and travelled distance per scroller during measurement
  const sc = P.scrollers = {};
  P.trackScroller = sel => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const s = sc[sel] = { sel, min: Infinity, max: -Infinity, travel: 0, last: el.scrollTop, scrollEvents: 0, samples: [], scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, start: el.scrollTop };
    el.addEventListener('scroll', () => { s.scrollEvents++; }, { passive: true });
    const mh = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.st;
    P.scrollerSamplers.push(() => { const v = el.scrollTop; if (mh) mh.postMessage([sel, v, el.scrollHeight - el.clientHeight]); if (s.samples.length < 40000) s.samples.push([+now().toFixed(2), v]); s.min = Math.min(s.min, v); s.max = Math.max(s.max, v); s.travel += Math.abs(v - s.last); s.last = v; s.end = v; s.scrollHeightEnd = el.scrollHeight; });
    return true;
  };
  P.wheelSeen = 0; P.wheelPrevented = 0; P.wheelTargets = {}; addEventListener('wheel', e => { P.wheelSeen++; const c = []; for (let n = e.target; n && c.length < 5; n = n.parentElement) c.push(n.tagName.toLowerCase() + (typeof n.className === 'string' && n.className ? '.' + n.className.split(/\s+/)[0] : '')); const k = c.join(' < '); if (Object.keys(P.wheelTargets).length < 8 || P.wheelTargets[k]) P.wheelTargets[k] = (P.wheelTargets[k] || 0) + 1; }, { passive: true, capture: true }); addEventListener('wheel', e => { if (e.defaultPrevented) P.wheelPrevented++; }, { passive: true });
  P.pdStacks = {}; const opd = Event.prototype.preventDefault; Event.prototype.preventDefault = function () { if (this.type === 'wheel' && this.cancelable) { const k = ((new Error().stack || '').split('\n').slice(2, 5).map(f => f.trim().replace(/\?t=\d+/g, '').slice(0, 110)).join(' < ')); P.pdStacks[k] = (P.pdStacks[k] || 0) + 1; } return opd.apply(this, arguments); };
  P.scrollTargets = {}; addEventListener('scroll', e => { const t = e.target; const k = t === document ? 'document' : (t.tagName ? t.tagName.toLowerCase() + (typeof t.className === 'string' && t.className ? '.' + t.className.split(/\s+/)[0] : '') : '?'); P.scrollTargets[k] = (P.scrollTargets[k] || 0) + 1; }, { capture: true, passive: true });
  P.hit = (sel, x, y) => { const el = document.elementFromPoint(x, y), sc = document.querySelector(sel); const chain = []; for (let n = el; n && chain.length < 6; n = n.parentElement) chain.push(n.tagName.toLowerCase() + (typeof n.className === 'string' && n.className ? '.' + n.className.split(/\s+/)[0] : '')); return { chain, insideScroller: !!(el && sc && sc.contains(el)), wheelSeen: P.wheelSeen }; };
  P.setScrollTop = (sel, v) => { document.querySelector(sel).scrollTop = v; desc.set.call(document.querySelector(sel), v); return document.querySelector(sel).scrollTop; };
  P.now = () => now();
  P.census = () => ({ total: document.getElementsByTagName('*').length, svg: document.getElementsByTagName('svg').length, canvas: document.getElementsByTagName('canvas').length, inbCheck: document.querySelectorAll('.inb-check').length, inbRows: document.querySelectorAll('[class*="inb-row"], [class*="inb-item"]').length, scoutElements: (document.querySelector('.scout-pane-root') || document.createElement('i')).getElementsByTagName('*').length });
  P.rect = sel => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }; };

  P.start = () => {
    for (const o of [writes, mut, renders]) for (const k of Object.keys(o)) if (typeof o[k] === 'number') o[k] = 0;
    writes.byTarget = {}; writes.stacks = {}; mut.byTarget = {}; renders.byName = {}; renders.commitDurations = []; renders.sanity = null;
    for (const k of Object.keys(rafCallers)) delete rafCallers[k]; for (const k of Object.keys(P.rafBySite)) delete P.rafBySite[k]; mut.scout = 0; mut.scoutAttr = 0; mut.inbCheck = 0;
    P.counters = { ...P.counters, threadHistoryAtStart: P.counters.threadHistory || 0 };
    TL.length = 0; P.commits.length = 0; P.tilesPerHome.length = 0; for (const o of [P.observers, P.timers, P.changes, P.layout.bySite, P.layout.byApi]) for (const k of Object.keys(o)) delete o[k]; P.layout.calls = 0; P.layout.ms = 0; P.layout.slow = 0; renders.maxActual = 0; rafStamps.length = 0; P.execByName = {};
    rafDeltas.length = 0; stalls.length = 0; rafLast = 0; msgLast = 0;
    P.startedAt = now();
    P.animsAtStart = document.getAnimations().length;
    P.measuring = true; renders.lastCommitAt = now();
    rafOn = true; origRaf(rafTick); msgOn = true; ch.port2.postMessage(0);
  };
  P.stop = () => {
    const durationMs = now() - P.startedAt;
    rafOn = false; msgOn = false; P.measuring = false;
    const secs = durationMs / 1000;
    const med = a => { const x = a.filter(v => v != null).sort((p, q) => p - q); return x.length ? +x[Math.floor(x.length / 2)].toFixed(1) : null; };
    const clip = (e, a, b) => Math.max(0, Math.min(e[1], b) - Math.max(e[0], a));
    const unionMs = (es, a, b) => { const iv = es.map(e => [Math.max(e[0], a), Math.min(e[1], b)]).filter(x => x[1] > x[0]).sort((p, q) => p[0] - q[0]); let tot = 0, cur = null; for (const x of iv) { if (!cur || x[0] > cur[1]) { if (cur) tot += cur[1] - cur[0]; cur = [x[0], x[1]]; } else cur[1] = Math.max(cur[1], x[1]); } if (cur) tot += cur[1] - cur[0]; return tot; };
    const gapRows = rafStamps.filter(x => x[1] - x[0] > 100).map(([a, b]) => {
      const es = TL.filter(e => e[1] > a && e[0] < b);
      const by = {}; for (const e of es) { if (e[1] - e[0] <= 0) continue; const k = e[2]; (by[k] = by[k] || []).push(e); }
      const kinds = {}; for (const [k, v] of Object.entries(by)) kinds[k] = +unionMs(v, a, b).toFixed(1);
      const top = Object.entries(by.timer || []).length ? null : null;
      const dom = es.filter(e => e[1] - e[0] > 0).sort((p, q) => clip(q, a, b) - clip(p, a, b)).slice(0, 3).map(e => `${e[2]} ${String(e[3]).slice(0, 60)} ${clip(e, a, b).toFixed(0)}ms`);
      const explained = unionMs(es, a, b);
      const events = es.filter(e => e[2] === 'ipc' || e[2] === 'emit').map(e => String(e[3])).filter(n => !/level$/.test(n));
      return { startMs: Math.round(a), gapMs: Math.round(b - a), explainedMs: Math.round(explained), kinds, biggest: dom, nearbyIpcEmit: [...new Set(events)].slice(0, 5) };
    });
    const kindsSeen = ['commit', 'timer', 'raf-cb', 'mo', 'ro', 'layout'];
    const gapSummary = { count: gapRows.length, coincide: {}, medianOverlapMs: {}, unattributed: gapRows.filter(g => g.explainedMs < 0.5 * g.gapMs).length, medianExplainedFraction: med(gapRows.map(g => g.explainedMs / g.gapMs * 100)) };
    for (const k of kindsSeen) { const v = gapRows.filter(g => (g.kinds[k] || 0) >= 1); gapSummary.coincide[k] = v.length; gapSummary.medianOverlapMs[k] = med(v.map(g => g.kinds[k])); }
    gapSummary.primary = {}; for (const g of gapRows) { const e = Object.entries(g.kinds).sort((p, q) => q[1] - p[1])[0]; const k = e && e[1] >= 0.3 * g.gapMs ? e[0] : 'unattributed(<30% of gap in JS: style/layout/paint/compositor/IPC)'; gapSummary.primary[k] = (gapSummary.primary[k] || 0) + 1; }
    const rmsList = P.commits.map(c => c.renderMs).sort((p, q) => p - q);
    const trig = {}; for (const c of P.commits) { const k = c.trigger || 'none'; trig[k] = (trig[k] || 0) + 1; }
    const agg = o => Object.fromEntries(Object.entries(o).sort((p, q) => (q[1].ms || q[1]) - (p[1].ms || p[1])).slice(0, 8).map(([k, v]) => [k, typeof v === 'object' ? { n: v.n, ms: +v.ms.toFixed(1), ...(v.records != null ? { records: v.records } : {}), ...(v.delay != null ? { delay: v.delay } : {}) } : v]));
    const rn = {}; for (const [k, v] of Object.entries(renders.byName)) rn[k] = +(v / secs).toFixed(2);
    const interesting = /^(InflowInbox|CheckCell|InflowRow|InboxRow|ScoutApp|ScoutPane|DesktopWorkspace|DesktopApp|HomeView|StudioHome|ConversationPane|ThreadTranscript|ProjectTile|MessageMarkdown|Message|ToolActivity|ThreadCard|CallRibbon|DashboardCall|CallStage|ChatMessage)/;
    const top = Object.entries(renders.byName).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n, c]) => [n, +(c / secs).toFixed(2)]);
    const named = {}; for (const [k, v] of Object.entries(rn)) if (interesting.test(k)) named[k] = v;
    const namedExec = {}; for (const [k, v] of Object.entries(P.execByName)) if (interesting.test(k)) namedExec[k] = +(v / secs).toFixed(2);
    const topExec = Object.entries(P.execByName).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([n, c]) => [n, +(c / secs).toFixed(2)]);
    const all = document.getElementsByTagName('*');
    return {
      durationMs: Math.round(durationMs),
      frames: summary(rafDeltas),
      stalls: { count: stalls.length, max: stalls.length ? Math.max(...stalls.map(s => s.gap)) : 0, list: stalls.slice(0, 15) },
      react: { commits: renders.commits, commitsPerSec: +(renders.commits / secs).toFixed(2), renderedFibersPerSec: +(renders.renderedFibers / secs).toFixed(1),
        walkCostMs: summary(renders.commitDurations), namedPerSec: named, namedExecPerSec: namedExec, topExecPerSec: topExec, topPerSec: top, sanity: renders.sanity },
      round2: {
        gapSummary, gaps: gapRows.slice(0, 40),
        renderMsPerSec: +(renders.maxActual / secs).toFixed(1), commitRenderMs: { n: rmsList.length, p50: rmsList.length ? rmsList[Math.floor(rmsList.length / 2)] : null, p95: rmsList.length ? rmsList[Math.floor(rmsList.length * .95)] : null, max: rmsList.length ? rmsList[rmsList.length - 1] : null },
        commitTriggers: Object.fromEntries(Object.entries(trig).sort((p, q) => q[1] - p[1]).slice(0, 10)),
        changedByComponent: Object.fromEntries(Object.entries(P.changes).map(([k, v]) => [k, { renders: v.n, props: Object.fromEntries(Object.entries(v.props).sort((p, q) => q[1] - p[1]).slice(0, 8)), hooks: Object.fromEntries(Object.entries(v.hooks).sort((p, q) => q[1] - p[1]).slice(0, 8)) }])),
        tilesPerHomeViewRender: med(P.tilesPerHome), observers: agg(P.observers), timers: agg(P.timers),
        layout: { calls: P.layout.calls, totalMs: +P.layout.ms.toFixed(1), slowReads: P.layout.slow, byApi: agg(P.layout.byApi), topSites: agg(P.layout.bySite) },
        longGapsAbs: rafStamps.filter(x => x[1] - x[0] > 100).slice(0, 400),
        busy: { rafGapSumOver50ms: Math.round(rafDeltas.filter(x => x > 50).reduce((p, q) => p + q, 0)), longGapCount100: rafDeltas.filter(x => x > 100).length, rafGapSumOver20msExcess: Math.round(rafDeltas.filter(x => x > 20).reduce((p, q) => p + q - 16.7, 0)) },
      },
      scrollWrites: { ...writes }, mutations: { ...mut, byTarget: Object.fromEntries(Object.entries(mut.byTarget).sort((a, b) => b[1] - a[1]).slice(0, 10)) },
      rafBySite: Object.fromEntries(Object.entries(P.rafBySite).sort((a, b) => b[1].ms - a[1].ms).slice(0, 8).map(([k, v]) => [k, { calls: v.n, callsPerSec: +(v.n / secs).toFixed(1), msPerSec: +(v.ms / secs).toFixed(1) }])),
      rafCallers: Object.fromEntries(Object.entries(rafCallers).sort((a, b) => b[1] - a[1]).slice(0, 6)),
      threadHistoryCalls: (P.counters.threadHistory || 0) - (P.counters.threadHistoryAtStart || 0),
      census: P.census(), domElements: all.length, svgElements: document.getElementsByTagName('svg').length,
      animations: { atStart: P.animsAtStart, atEnd: document.getAnimations().length, infiniteElements: [...document.getAnimations()].filter(a => a.effect && a.effect.getComputedTiming().iterations === Infinity).length },
      scrollEventTargets: P.scrollTargets, wheel: { targets: P.wheelTargets, preventDefaultCalls: P.pdStacks, seen: P.wheelSeen, defaultPrevented: P.wheelPrevented }, scrollers: sc, ipcCounts: P.ipcCounts, switches,
    };
  };
})();
