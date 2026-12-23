// Attribution add-on for probe.js (loaded by fixture.html when the query has `x=<modes>`; classic script, runs after probe.js, before the app).
// Modes (comma separated): layout, listeners, raf, timers, react, ids, office, pix, rive, census.   css=<names> injects discriminator stylesheets.
// Everything lands in window.__probe.stop().x (merged below). Attribution runs only: some modes perturb timing (stack capture per call, getImageData), so
// never compare their frame numbers with the B2 baseline; use them for counts, shares and call sites.
(() => {
  const P = window.__probe; if (!P || P.__x) return; P.__x = true;
  const q = new URLSearchParams(location.search);
  const modes = new Set((q.get('x') || '').split(',').filter(Boolean));
  const now = () => performance.now();
  const X = P.xout = { modes: [...modes] };
  const frames = (n = 3, skip = 0) => (new Error().stack || '').split('\n').filter(l => l && !/^Error/.test(l.trim()) && !/probe\.js|user-script|\[native code\]/.test(l)).slice(skip, skip + n).map(l => l.trim().replace(/^at /, '').replace(/\?t=\d+/g, '').replace(/https?:\/\/127\.0\.0\.1:\d+/, ''));
  const agg = (o, k, ms) => { const e = o[k] || (o[k] = { n: 0, ms: 0 }); e.n++; e.ms += ms; };
  const tlabel = t => t === window ? 'window' : t === document ? 'document' : (t && t.tagName ? t.tagName.toLowerCase() + (typeof t.className === 'string' && t.className ? '.' + t.className.trim().split(/\s+/).slice(0, 2).join('.') : '') : '?');
  const top = (o, n = 40) => Object.fromEntries(Object.entries(o).sort((a, b) => (b[1].ms ?? b[1].n ?? b[1]) - (a[1].ms ?? a[1].n ?? a[1])).slice(0, n).map(([k, v]) => [k, typeof v === 'object' && v.ms != null ? { n: v.n, ms: +v.ms.toFixed(2) } : v]));
  const finishers = [], starters = [];

  // ---------------- css discriminators (injected at document start) ----------------
  const CSS = {
    noanim: '*,*::before,*::after{animation:none!important;transition:none!important}',
    noinf: '*,*::before,*::after{animation-iteration-count:1!important}',
    containrows: '.chat-transcript article,.chat-transcript>*{contain:layout paint}',
    containtiles: '.studio-right button,.studio-right [class*="tile"],.studio-right [class*="project"]{contain:layout paint}',
    noshadow: '.studio-chief-thread *,.studio-right *,.thread-sheet-body *{box-shadow:none!important;filter:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;text-shadow:none!important}',
    hidecanvasv: 'canvas{visibility:hidden!important}',
    hidecanvasd: 'canvas{display:none!important}',
    hidesvg: '.chat-transcript svg,.studio-right svg,.thread-sheet-body svg{visibility:hidden!important}',
  };
  const cssNames = (q.get('css') || '').split(',').filter(Boolean);
  if (cssNames.length) {
    const st = document.createElement('style'); st.id = '__xcss';
    st.textContent = cssNames.map(n => CSS[n] || '').join('\n');
    (document.head || document.documentElement).appendChild(st);
    X.css = cssNames;
  }

  // ---------------- forced layout reads, raw call sites ----------------
  if (modes.has('layout')) {
    const L = X.layout = { bySite: {}, byApi: {}, scrollTopWrites: {} };
    const rec = (api, t0) => { if (!P.measuring) return; const d = now() - t0; const k = api + ' | ' + frames(2).join(' < '); agg(L.bySite, k, d); agg(L.byApi, api, d); };
    const wrapGet = (proto, prop) => { const d = Object.getOwnPropertyDescriptor(proto, prop); if (!d || !d.get) return; const g = d.get; Object.defineProperty(proto, prop, { ...d, get() { const t0 = now(); const v = g.call(this); rec(prop, t0); return v; } }); };
    for (const p of ['scrollHeight', 'scrollWidth', 'clientHeight', 'clientWidth', 'clientTop', 'clientLeft', 'scrollTop', 'scrollLeft']) wrapGet(Element.prototype, p);
    for (const p of ['offsetHeight', 'offsetWidth', 'offsetTop', 'offsetLeft']) wrapGet(HTMLElement.prototype, p);
    for (const fn of ['getBoundingClientRect', 'getClientRects']) { const o = Element.prototype[fn]; Element.prototype[fn] = function (...a) { const t0 = now(); const v = o.apply(this, a); rec(fn, t0); return v; }; }
    { const o = window.getComputedStyle; window.getComputedStyle = function (...a) { const r = o.apply(this, a); if (P.measuring) { const k = 'getComputedStyle | ' + frames(2).join(' < '); agg(L.bySite, k, 0); agg(L.byApi, 'getComputedStyle', 0); } return r; }; }
    { const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop'); const s = d.set; Object.defineProperty(Element.prototype, 'scrollTop', { ...d, set(v) { if (P.measuring) agg(L.scrollTopWrites, frames(2).join(' < '), 0); return s.call(this, v); } }); }
    finishers.push(() => { L.bySite = top(L.bySite, 60); L.byApi = top(L.byApi); L.scrollTopWrites = top(L.scrollTopWrites, 20); });
  }

  // ---------------- scroll/wheel/resize listeners: registration site, calls, ms ----------------
  if (modes.has('listeners')) {
    const LS = X.listeners = {};
    const ael = EventTarget.prototype.addEventListener, rel = EventTarget.prototype.removeEventListener, wm = new WeakMap();
    EventTarget.prototype.addEventListener = function (type, fn, opts) {
      if (!/^(scroll|scrollend|wheel|touchmove|resize|pointermove|mousemove)$/.test(type) || typeof fn !== 'function') return ael.call(this, type, fn, opts);
      let w = wm.get(fn);
      if (!w) { const key = `${type} on ${tlabel(this)} @ ${frames(3).join(' < ')}`; w = function (...a) { if (!P.measuring) return fn.apply(this, a); const t0 = now(); try { return fn.apply(this, a); } finally { agg(LS, key, now() - t0); } }; wm.set(fn, w); }
      return ael.call(this, type, w, opts);
    };
    EventTarget.prototype.removeEventListener = function (type, fn, opts) { return rel.call(this, type, (typeof fn === 'function' && wm.get(fn)) || fn, opts); };
    finishers.push(() => { X.listeners = top(LS, 30); });
  }

  // ---------------- rAF callers (raw call sites) with callback time ----------------
  if (modes.has('raf') || modes.has('office') || modes.has('pix')) {
    const R = X.raf = {};
    const o = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = cb => {
      const k = frames(2).join(' < ');
      return o(function (ts) { const t0 = now(); try { return cb.call(this, ts); } finally { if (P.measuring) agg(R, k, now() - t0); } });
    };
    finishers.push(() => { X.raf = top(R, 25); });
  }
  if (modes.has('timers')) {
    const T = X.timers = {};
    for (const fn of ['setTimeout', 'setInterval']) {
      const o = window[fn].bind(window);
      window[fn] = (cb, ms, ...r) => { if (typeof cb !== 'function') return o(cb, ms, ...r); const k = `${fn}(${ms ?? 0}) ` + frames(2).join(' < '); return o(function (...a) { const t0 = now(); try { return cb.apply(this, a); } finally { if (P.measuring) agg(T, k, now() - t0); } }, ms, ...r); };
    }
    for (const nm of ['MutationObserver', 'ResizeObserver', 'IntersectionObserver']) {
      const C = window[nm]; if (!C) continue;
      window[nm] = function (cb, ...r) { const k = `${nm} ` + frames(2).join(' < '); return new C(function (...a) { const t0 = now(); try { return cb.apply(this, a); } finally { if (P.measuring) agg(T, k, now() - t0); } }, ...r); };
      window[nm].prototype = C.prototype;
    }
    finishers.push(() => { X.timers = top(T, 25); });
  }

  // ---------------- React: per commit class, who performed work and why ----------------
  if (modes.has('react') || modes.has('ids')) {
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    const R = X.react = { commits: [], classes: {}, radix: {}, ids: {}, examples: {} };
    const prev = hook.onCommitFiberRoot;
    let since = 0;
    const ctxIds = new Map();
    const nameOf = f => { const t = f.type; if (!t) return null; if (typeof t === 'function') return t.displayName || t.name || 'anon'; if (t.displayName) return t.displayName; const inner = t.render || t.type; return inner ? (inner.displayName || inner.name || null) : null; };
    const ctxName = c => { if (!c) return '?'; if (c.displayName) return c.displayName; let id = ctxIds.get(c); if (!id) { const v = c._currentValue; id = 'ctx#' + (ctxIds.size + 1) + (v && typeof v === 'object' ? '{' + Object.keys(v).slice(0, 6).join(',') + '}' : ':' + typeof v); ctxIds.set(c, id); } return id; };
    const summ = v => { try { if (v === null) return 'null'; const t = typeof v; if (t === 'function') return 'fn'; if (t !== 'object') return `${t}:${String(v).slice(0, 24)}`; if (Array.isArray(v)) return `array(${v.length})`; return `obj{${Object.keys(v).slice(0, 8).join(',')}}`; } catch { return '?'; } };
    // how a changed array/object differs: items whose identity changed (by position) / keys whose value identity changed
    const shallow = (a, b) => { try { if (Array.isArray(a) && Array.isArray(b)) { let diff = 0; const byId = new Map(); for (const x of a) if (x && x.id != null) byId.set(x.id, x); let idDiff = 0; for (let i = 0; i < b.length; i++) { if (a[i] !== b[i]) diff++; const x = b[i]; if (x && x.id != null && byId.get(x.id) !== x) idDiff++; } return `items ${a.length}->${b.length}: ${diff} differ by position, ${idDiff} differ by id`; } if (a && b && typeof a === 'object' && typeof b === 'object') { const ks = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !Object.is(a[k], b[k])); return `keys changed: ${ks.slice(0, 8).join(',')}${ks.length > 8 ? '…' : ''}`; } } catch { } return ''; };
    const RADIX = /^(Menu|MenuProvider|MenuRoot|MenuContent|MenuItem|Popper|PopperProvider|PopperContent|PopperAnchor|Presence|DropdownMenu.*|Popover.*|Tooltip.*|Dialog.*|ContextMenu.*|Portal|RovingFocus.*|Collection.*|FocusScope|DismissableLayer|Slot|Primitive.*|Select.*)$/;
    const TL = P.timeline;
    const classify = t0 => {
      let host = false, cmd = false, tick = false, last = null;
      for (let i = TL.length - 1; i >= 0 && i > TL.length - 400; i--) { const e = TL[i]; if (t0 - e[1] > 200) break; if (e[2] === 'ipc-done' && e[3] === 'snapshot_since') host = true; else if (e[2] === 'ipc-done' && /^commander_/.test(e[3])) cmd = true; else if (e[2] === 'emit' && /^voice-call:\/\/(level|state)/.test(e[3])) tick = true; else if (!last && ['timer', 'raf-cb', 'mo', 'ro', 'emit', 'ipc-done'].includes(e[2])) last = e[2] + ':' + String(e[3]).slice(0, 50); }
      return host ? 'host-push' : cmd ? 'commander-poll' : tick ? 'call-tick' : 'other(' + (last || 'none') + ')';
    };
    const diag = f => {
      const alt = f.alternate; if (!alt) return { mount: true };
      const out = { props: [], hooks: [], ctx: [], ex: [] };
      const a = alt.memoizedProps || {}, b = f.memoizedProps || {};
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (!Object.is(a[k], b[k])) { out.props.push(k); out.ex.push(`${k}: ${summ(a[k])} -> ${summ(b[k])} ${shallow(a[k], b[k])}`); }
      if (f.tag === 0 || f.tag === 11 || f.tag === 15) {
        let x = f.memoizedState, y = alt.memoizedState, i = 0; const types = (f._debugHookTypes || []).filter(t => t !== 'useContext' && t !== 'use');
        while (x && y && i < 600) { const ty = types[i] || '?'; if (/^(useState|useReducer|useSyncExternalStore)$/.test(ty) && !Object.is(x.memoizedState, y.memoizedState)) { out.hooks.push(`${i}:${ty}`); out.ex.push(`hook ${i}:${ty}: ${summ(y.memoizedState)} -> ${summ(x.memoizedState)} ${shallow(y.memoizedState, x.memoizedState)}`); } x = x.next; y = y.next; i++; }
      }
      const dn = f.dependencies && f.dependencies.firstContext, da = alt.dependencies && alt.dependencies.firstContext;
      if (dn) { const old = new Map(); for (let d = da; d; d = d.next) old.set(d.context, d.memoizedValue); for (let d = dn; d; d = d.next) if (old.has(d.context) && !Object.is(old.get(d.context), d.memoizedValue)) { out.ctx.push(ctxName(d.context)); out.ex.push(`context ${ctxName(d.context)}: ${summ(old.get(d.context))} -> ${summ(d.memoizedValue)} ${shallow(old.get(d.context), d.memoizedValue)}`); } }
      return out;
    };
    let appFiber = null, prevDb = null; const jsonOf = new WeakMap();
    const findApp = root => { if (appFiber && appFiber.alternate !== undefined) { for (const c of [appFiber, appFiber.alternate]) if (c && c.return) { let r = c; while (r.return) r = r.return; if (r === root.current || r.stateNode === root) return c; } } const st = [root.current]; let n = 0; while (st.length && n++ < 400) { const f = st.pop(); if (f.sibling) st.push(f.sibling); if (f.child) st.push(f.child); if (nameOf(f) === 'DesktopWorkspace') return (appFiber = f); } return null; };
    const dbOf = f => { for (let h = f.memoizedState, i = 0; h && i < 800; h = h.next, i++) { const v = h.memoizedState; if (v && typeof v === 'object' && Array.isArray(v.sessions) && Array.isArray(v.projects)) return v; } return null; };
    const idStats = (cls, db) => {
      if (!db) return;
      if (prevDb && prevDb !== db) {
        const rec = { changedTopLevel: [], arrays: {} };
        for (const k of Object.keys(db)) {
          const a = prevDb[k], b = db[k]; if (Object.is(a, b)) continue; rec.changedTopLevel.push(k);
          if (Array.isArray(a) && Array.isArray(b)) {
            const byId = new Map(); for (const x of a) if (x && x.id != null) byId.set(x.id, x);
            let identityChanged = 0, contentChanged = 0, added = 0;
            for (const x of b) { if (!x || x.id == null) continue; const o = byId.get(x.id); if (!o) { added++; continue; } if (o !== x) { identityChanged++; let same = false; try { same = (jsonOf.get(o) ?? JSON.stringify(o)) === JSON.stringify(x); } catch { } if (!same) contentChanged++; } }
            rec.arrays[k] = { len: b.length, arrayIdentityChanged: true, itemsIdentityChanged: identityChanged, itemsContentChanged: contentChanged, added };
          } else rec.arrays[k] = { type: typeof b, summary: summ(b) + ' ' + shallow(a, b) };
        }
        (R.ids[cls] = R.ids[cls] || []).length < 60 && R.ids[cls].push(rec);
      }
      prevDb = db;
    };
    hook.onCommitFiberRoot = function (id, root, ...rest) {
      if (P.measuring) {
        const t0 = now();
        const cls = classify(t0);
        const exec = {}, visited = {}, selfBy = {}; let executed = 0;
        const stack = [root.current];
        const CL = R.classes[cls] = R.classes[cls] || { commits: 0, rootMs: 0, why: {} };
        const owners = f => { const chain = []; for (let p = f.return; p && chain.length < 4; p = p.return) { const n = (p.tag === 0 || p.tag === 11 || p.tag === 14 || p.tag === 15) ? nameOf(p) : null; if (n && !RADIX.test(n) && !/^(anon|Primitive|Slot)/.test(n)) chain.push(n); } return chain.join('<'); };
        while (stack.length) {
          const f = stack.pop(); if (f.sibling) stack.push(f.sibling); if (f.child) stack.push(f.child);
          if (!(f.tag === 0 || f.tag === 11 || f.tag === 14 || f.tag === 15)) continue;
          if (!(f.actualStartTime > since)) continue;
          const n = nameOf(f); if (!n) continue;
          visited[n] = (visited[n] || 0) + 1;
          if (!(f.flags & 1)) continue;
          exec[n] = (exec[n] || 0) + 1; executed++;
          let kids = 0; for (let c = f.child; c; c = c.sibling) if (c.actualStartTime > since) kids += c.actualDuration || 0;
          const self = Math.max(0, (f.actualDuration || 0) - kids); selfBy[n] = (selfBy[n] || 0) + self;
          const d = diag(f);
          const W = CL.why[n] = CL.why[n] || { n: 0, selfMs: 0, mount: 0, parentOnly: 0, props: {}, hooks: {}, ctx: {} };
          W.n++; W.selfMs += self;
          if (d.mount) W.mount++;
          else { for (const k of d.props) W.props[k] = (W.props[k] || 0) + 1; for (const k of d.hooks) W.hooks[k] = (W.hooks[k] || 0) + 1; for (const k of d.ctx) W.ctx[k] = (W.ctx[k] || 0) + 1; if (!d.props.length && !d.hooks.length && !d.ctx.length) W.parentOnly++; }
          const ex = R.examples[n] = R.examples[n] || new Set(); if (d.ex) for (const e of d.ex) if (ex.size < 14) ex.add(e);
          if (n === 'TranscriptRow' && f.alternate) { const a = f.alternate.memoizedProps?.deps, b = f.memoizedProps?.deps; if (Array.isArray(a) && Array.isArray(b)) for (let i = 0; i < Math.max(a.length, b.length); i++) if (!Object.is(a[i], b[i])) { const key = `deps[${i}] ${summ(a[i])} -> ${summ(b[i])} ${shallow(a[i], b[i])}`; (W.deps = W.deps || {})[key.slice(0, 160)] = ((W.deps || {})[key.slice(0, 160)] || 0) + 1; } }
          if (/^(MenuProvider|Menu|Popper|PopperProvider|Presence|DropdownMenu|DropdownMenuProvider|Popover|PopoverProvider|Tooltip|TooltipProvider)$/.test(n)) { const key = `${n} <- ${owners(f)}`; const Rd = R.radix[cls] = R.radix[cls] || {}; Rd[key] = (Rd[key] || 0) + 1; }
        }
        CL.commits++; const rootMs = root.current.actualDuration || 0; CL.rootMs += rootMs;
        CL.sumExecuted = (CL.sumExecuted || 0) + executed;
        for (const [n, c] of Object.entries(exec)) { const W = CL.why[n]; W.perCommitMax = Math.max(W.perCommitMax || 0, c); }
        for (const [n, c] of Object.entries(visited)) { const W = CL.why[n] || (CL.why[n] = { n: 0, selfMs: 0, mount: 0, parentOnly: 0, props: {}, hooks: {}, ctx: {} }); W.visited = (W.visited || 0) + c; }
        if (R.commits.length < 600) R.commits.push({ t: +t0.toFixed(0), cls, rootMs: +rootMs.toFixed(1), executed, top: Object.entries(exec).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n, c]) => n + '×' + c).join(' ') });
        if (modes.has('ids')) { const app = findApp(root); if (app) idStats(cls, dbOf(app) || dbOf(app.alternate || app)); }
      }
      since = now();
      return prev ? prev.call(this, id, root, ...rest) : undefined;
    };
    finishers.push(() => {
      for (const CL of Object.values(R.classes)) { CL.rootMsAvg = CL.commits ? +(CL.rootMs / CL.commits).toFixed(2) : 0; CL.executedAvg = CL.commits ? +(CL.sumExecuted / CL.commits).toFixed(1) : 0; const w = CL.why; for (const [n, v] of Object.entries(w)) { v.selfMs = +v.selfMs.toFixed(2); v.perCommit = CL.commits ? +(v.n / CL.commits).toFixed(2) : 0; if (v.visited != null) v.visitedPerCommit = +(v.visited / CL.commits).toFixed(1); if (!v.n) delete w[n]; } CL.why = Object.fromEntries(Object.entries(w).sort((a, b) => b[1].n - a[1].n).slice(0, 70)); }
      R.examples = Object.fromEntries(Object.entries(R.examples).map(([k, v]) => [k, [...v]]).slice(0, 80));
    });
  }

  // ---------------- canvas: office7 draw cost split, pixel identity, rive ----------------
  if (modes.has('office') || modes.has('pix') || modes.has('rive')) {
    const proto = CanvasRenderingContext2D.prototype;
    const O = X.office = { drawCalls: 0, perCanvas: [], groups: {}, fontSets: 0, fonts: {}, callsPerDraw: {}, notes: [] };
    const ctxInfo = new WeakMap(); let cid = 0;
    const info = ctx => { let i = ctxInfo.get(ctx); if (!i) { i = { id: ++cid, calls: 0, ms: 0, groups: {}, fontSets: 0, fonts: new Set(), draws: 0, w: ctx.canvas.width, h: ctx.canvas.height, cls: ctx.canvas.className, parent: ctx.canvas.parentElement && ctx.canvas.parentElement.className }; ctxInfo.set(ctx, i); allCtx.push(i); } return i; };
    const allCtx = [];
    const group = n => /^(measureText)$/.test(n) ? 'measureText' : /^(fillText|strokeText)$/.test(n) ? 'fillText' : /^(beginPath|closePath|moveTo|lineTo|arc|arcTo|ellipse|rect|roundRect|quadraticCurveTo|bezierCurveTo)$/.test(n) ? 'path' : /^(fill|stroke|fillRect|strokeRect|clearRect|drawImage|clip|putImageData)$/.test(n) ? 'paint' : /^(save|restore|translate|rotate|scale|setTransform|transform|resetTransform|setLineDash)$/.test(n) ? 'state' : /^(createLinearGradient|createRadialGradient|createPattern|addColorStop)$/.test(n) ? 'gradient' : 'other';
    let inCb = 0, cbCtx = new Set();
    for (const name of Object.getOwnPropertyNames(proto)) {
      const d = Object.getOwnPropertyDescriptor(proto, name); if (!d) continue;
      if (typeof d.value === 'function' && name !== 'constructor') {
        const o = d.value, g = group(name);
        proto[name] = function (...a) { if (!P.measuring) return o.apply(this, a); const i = info(this); i.calls++; const t0 = now(); const r = o.apply(this, a); const dt = now() - t0; i.ms += dt; const e = i.groups[g] || (i.groups[g] = { n: 0, ms: 0 }); e.n++; e.ms += dt; if (name === 'setTransform') { i.draws++; } if (inCb) cbCtx.add(this); return r; };
      } else if (d.set && d.get) {
        const s = d.set, g = name === 'font' ? 'fontSet' : 'styleSet';
        Object.defineProperty(proto, name, { ...d, set(v) { if (!P.measuring) return s.call(this, v); const i = info(this); i.calls++; const t0 = now(); s.call(this, v); const dt = now() - t0; i.ms += dt; const e = i.groups[g] || (i.groups[g] = { n: 0, ms: 0 }); e.n++; e.ms += dt; if (name === 'font') { i.fontSets++; i.fonts.add(String(v)); } if (inCb) cbCtx.add(this); } });
      }
    }
    // frame callbacks: pixel hashing after the callback of any rAF that touched a canvas
    const doPix = modes.has('pix') || modes.has('rive');
    const PX = X.pix = { canvases: {} };
    const BLK = 64;
    const hashCanvas = (cv, key) => {
      try {
        const w = cv.width, h = cv.height; if (!w || !h) return;
        let tmp = hashCanvas.tmp || (hashCanvas.tmp = document.createElement('canvas')); const bw = Math.ceil(w / BLK), bh = Math.ceil(h / BLK);
        // downscale into one pixel-block grid by drawing the canvas into a bw x bh canvas with smoothing off (fast; sensitive to any change inside a block only approximately), plus an exact full hash when small
        tmp.width = bw * 2; tmp.height = bh * 2; const tc = tmp.getContext('2d', { willReadFrequently: true }); tc.imageSmoothingEnabled = true; tc.imageSmoothingQuality = 'low'; tc.clearRect(0, 0, tmp.width, tmp.height); tc.drawImage(cv, 0, 0, tmp.width, tmp.height);
        const data = new Uint32Array(tc.getImageData(0, 0, tmp.width, tmp.height).data.buffer);
        let h32 = 2166136261 >>> 0; for (let i = 0; i < data.length; i++) { h32 = (h32 ^ data[i]) >>> 0; h32 = Math.imul(h32, 16777619) >>> 0; }
        const S = PX.canvases[key] || (PX.canvases[key] = { frames: 0, changed: 0, last: null, lastData: null, blocks: {}, w, h, cls: cv.className, bw, bh });
        S.frames++;
        if (S.last !== null && S.last !== h32) { S.changed++; if (S.lastData && S.lastData.length === data.length) for (let i = 0; i < data.length; i++) if (S.lastData[i] !== data[i]) { const bx = (i % tmp.width) >> 1, by = Math.floor(i / tmp.width) >> 1; const k = `${bx * BLK},${by * BLK}`; S.blocks[k] = (S.blocks[k] || 0) + 1; } }
        S.last = h32; S.lastData = data.slice();
      } catch (e) { PX.error = String(e); }
    };
    const oraf = window.requestAnimationFrame;
    window.requestAnimationFrame = cb => { const site = frames(2).join(' < '); return oraf.call(window, function (ts) {
      if (!P.measuring) return cb.call(this, ts);
      const isOffice = /useCampus/.test(site), isRive = /rive/i.test(site);
      inCb++; cbCtx = new Set(); const t0 = now(); let r;
      try { r = cb.call(this, ts); } finally { inCb--; const dt = now() - t0; if (isOffice) { O.cbN = (O.cbN || 0) + 1; O.cbMs = (O.cbMs || 0) + dt; if (cbCtx.size) { O.drawCalls++; O.drawMs = (O.drawMs || 0) + dt; } } }
      if (doPix && isOffice) for (const c of cbCtx) hashCanvas(c.canvas, 'office');
      if (modes.has('rive') && isRive) { let k = 0; for (const cv of document.querySelectorAll('canvas')) { k++; if (cv.className && /office/i.test(cv.className)) continue; hashCanvas(cv, 'rive#' + k); } }
      return r;
    }); };
    window.requestAnimationFrame.__x = true;
    finishers.push(() => {
      O.perCanvas = allCtx.map(i => ({ id: i.id, w: i.w, h: i.h, cls: i.cls, parent: i.parent, calls: i.calls, ms: +i.ms.toFixed(1), draws: i.draws, fontSets: i.fontSets, distinctFonts: i.fonts.size, fonts: [...i.fonts].slice(0, 12), groups: Object.fromEntries(Object.entries(i.groups).map(([k, v]) => [k, { n: v.n, ms: +v.ms.toFixed(2) }])) })).sort((a, b) => b.calls - a.calls).slice(0, 4);
      O.cbMs = +(O.cbMs || 0).toFixed(1); O.drawMs = +(O.drawMs || 0).toFixed(1);
      for (const S of Object.values(PX.canvases)) { delete S.lastData; S.blocks = top(S.blocks, 12); S.fractionChanged = S.frames > 1 ? +(S.changed / (S.frames - 1)).toFixed(3) : null; }
      O.timerResolutionMs = (() => { let m = Infinity, a = now(); for (let i = 0; i < 2e5; i++) { const b = now(); if (b > a) { m = Math.min(m, b - a); a = b; } } return +m.toFixed(4); })();
    });
  }


  // ---------------- gaps >50 ms with JS-explained fraction (own rAF stamps; probe.js only keeps >100 ms) ----------------
  if (modes.has('gaps')) {
    const G = X.gaps = { stamps: 0, over50: 0, over100: 0, lostMs: 0, rows: [], jsUnexplainedOver50: 0 };
    let on = false, last = 0; const st = [];
    const tick = () => { if (!on) return; const t = now(); if (last) st.push([last, t]); last = t; P.rawRaf(tick); };
    starters.push(() => { on = true; last = 0; st.length = 0; P.rawRaf(tick); });
    const union = (es, a, b) => { const iv = es.map(e => [Math.max(e[0], a), Math.min(e[1], b)]).filter(x => x[1] > x[0]).sort((p, q) => p[0] - q[0]); let tot = 0, cur = null; for (const x of iv) { if (!cur || x[0] > cur[1]) { if (cur) tot += cur[1] - cur[0]; cur = [x[0], x[1]]; } else cur[1] = Math.max(cur[1], x[1]); } if (cur) tot += cur[1] - cur[0]; return tot; };
    finishers.push(() => {
      on = false; G.stamps = st.length;
      for (const [a, b] of st) { const g = b - a; if (g > 16.7) G.lostMs += g - 16.7; if (g > 50) { G.over50++; const es = P.timeline.filter(e => e[1] > a && e[0] < b && ['commit', 'timer', 'raf-cb', 'mo', 'ro'].includes(e[2]) && e[1] > e[0]); const ex = union(es, a, b); if (ex < 0.5 * g) G.jsUnexplainedOver50++; if (g > 100) G.over100++; if (G.rows.length < 60) G.rows.push({ gap: Math.round(g), jsMs: Math.round(ex) }); } }
      G.lostPct = +(G.lostMs / (now() - P.startedAt) * 100).toFixed(2);
    });
  }

  // ---------------- end-state census (canvases, infinite animations, visibility) ----------------
  finishers.push(() => {
    const vis = el => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); let hidden = []; for (let p = el; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.display === 'none') hidden.push('display:none ' + (p.className || p.tagName)); if (s.visibility === 'hidden') hidden.push('visibility:hidden ' + (p.className || p.tagName)); if (+s.opacity === 0) hidden.push('opacity:0 ' + (p.className || p.tagName)); } const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2); const hit = document.elementFromPoint(cx, cy); return { rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth, hiddenBy: hidden.slice(0, 3), centreHit: hit ? tlabel(hit) : null, centreHitIsOrInsideCanvas: !!(hit && (hit === el || el.contains(hit))), opacity: cs.opacity }; };
    X.canvases = [...document.querySelectorAll('canvas')].map(c => ({ cls: c.className, parent: c.parentElement && c.parentElement.className, attrs: [c.width, c.height], ...vis(c) }));
    const infs = {}; for (const a of document.getAnimations()) { const e = a.effect; if (!e || e.getComputedTiming().iterations !== Infinity) continue; const t = e.target; const k = (a.animationName || a.transitionProperty || '?') + ' | ' + (t ? tlabel(t) : '?'); let props = []; try { props = [...new Set(e.getKeyframes().flatMap(kf => Object.keys(kf).filter(p => !/^(offset|computedOffset|easing|composite)$/.test(p))))]; } catch { } const o = infs[k] || (infs[k] = { n: 0, props }); o.n++; }
    X.infiniteAnimations = Object.fromEntries(Object.entries(infs).sort((a, b) => b[1].n - a[1].n).slice(0, 30));
    X.allAnimationsByName = (() => { const m = {}; for (const a of document.getAnimations()) { const k = a.animationName || ('transition:' + a.transitionProperty); m[k] = (m[k] || 0) + 1; } return m; })();
  });

  if (P.start) { const s0 = P.start; P.start = function (...a) { for (const f of starters) f(); return s0.apply(this, a); }; }
  const s1 = P.stop;
  P.stop = function (...a) { const r = s1.apply(this, a); try { for (const f of finishers) f(); } catch (e) { X.finishError = String(e && e.stack || e); } r.x = X; return r; };
})();
