#!/usr/bin/env node
// Headless navigation benchmark for the REAL mobile UI (packages/app/src/mobile/MobileApp.tsx), a labelled SUBSTITUTE for the iOS
// simulator benchmark (run.sh + NavBenchUITests.swift) while the simulator toolchain is unusable. NOT device proof.
//
//   node scripts/tests/nav-bench/headless-mobile.mjs [--profiles realistic,fast] [--devices iphone,ipad] [--out <dir>] [--steps all|s1-s5,s8]
//
// Per profile it starts `vite --config vite.ios.config.ts` (apps/native) with the offline fixture (VITE_COMPANION_FIXTURE=1,
// SCENARIO=thread-sheet-stack, LATENCY=<profile>) and drives it with Playwright WebKit (hasTouch/isMobile). A second vite instance with
// VITE_COMPANION_FIXTURE_OFFLINE_AFTER=<k> serves S8 (k is calibrated: snapshot calls that succeeded by the time thread A showed content).
// Timing sources: (1) nav-timing events (globalThis.__freddaiNavTiming, each stamped with Date.now() by an init script), (2) a 16 ms DOM poll
// for the first transcript message after each tap, (3) screenshots at 300 ms and at content.
//
// Playwright: needs playwright-core with a WebKit build installed. Resolved from $PLAYWRIGHT_CORE (path to playwright-core/index.mjs) else
// /tmp/nb-pw/node_modules/playwright-core. Setup: mkdir -p /tmp/nb-pw && cd /tmp/nb-pw && npm init -y && npm i playwright-core@1.66.0
// && node node_modules/playwright-core/cli.js install webkit
//
// Harness differences vs the simulator build (stated in every summary): no native shell (the thread list is the web thread list, a thread opens
// as the web conversation screen, "back" is the web "Back to threads" button), and no Tauri bridge (see the view-cache probe in each run).
import { spawn, execSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync, rmSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const profiles = arg('profiles', 'realistic,fast').split(',');
const devices = arg('devices', 'iphone,ipad').split(',');
const outRoot = resolve(arg('out', join(repo, 'docs/verification/nav-cache/after/headless-mobile')));
const LATENCY = { realistic: '3500-4500', fast: '50-150' };
const DEVICES = { iphone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, label: 'iPhone 390x844@3x' }, ipad: { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, label: 'iPad 820x1180@2x' } };
const T = { A: { title: 'Native drawer for thread list', first: 'Build a native iOS drawer for the thread list.' }, B: { title: 'Fix flaky unread badge test', first: 'Fix flaky unread badge test' }, C: { title: 'Check the pricing page copy', first: 'Check the pricing page copy' }, MC: { first: 'What is blocked today?' } };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });

async function loadPlaywright() {
  const cands = [process.env.PLAYWRIGHT_CORE, '/tmp/nb-pw/node_modules/playwright-core/index.mjs'].filter(Boolean);
  for (const c of cands) if (existsSync(c)) return import(pathToFileURL(c).href);
  throw new Error(`playwright-core not found (tried ${cands.join(', ')}); see the setup note at the top of this file`);
}

const servers = [];
async function startVite(extraEnv) {
  const port = await freePort();
  const env = { ...process.env, VITE_COMPANION_FIXTURE: '1', VITE_COMPANION_FIXTURE_STALL: '0', VITE_COMPANION_FIXTURE_SCENARIO: 'thread-sheet-stack', ...extraEnv };
  const child = spawn('pnpm', ['exec', 'vite', '--config', 'vite.ios.config.ts', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], { cwd: join(repo, 'apps/native'), env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  const server = { port, child, stop: () => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } } };
  servers.push(server);
  for (let i = 0; i < 120; i++) { if (/Local:/.test(log)) { await sleep(300); return server; } await sleep(250); }
  server.stop(); throw new Error('vite did not start:\n' + log.slice(-800));
}
const stopAll = () => { for (const s of servers) s.stop(); };
process.on('exit', stopAll); process.on('SIGINT', () => { stopAll(); process.exit(130); });

const INIT = `(() => {
  window.__nbLog = []; let ring;
  Object.defineProperty(globalThis, '__freddaiNavTiming', { configurable: true, get() { return ring; }, set(v) {
    ring = v; const push = v.push.bind(v);
    v.push = (...evs) => { for (const e of evs) { try { e._t = Date.now(); window.__nbLog.push(e); } catch {} } return push(...evs); };
  } });
})();`;

// Runs in the page: samples the transcript pane every 100 ms and returns every change of what it shows (offsets are ms since the call), until an error or content shows or `timeout` passes.
const SAMPLE = ({ timeout }) => new Promise(resolve => {
  const t0 = Date.now(); const out = []; let last = '';
  const tick = () => {
    const tr = document.querySelector('.thread-transcript');
    const arts = tr ? tr.querySelectorAll('article[data-message-id]').length : 0;
    const loadingText = /Loading conversation/.test(document.body.innerText);
    const err = document.querySelector('.companion-transcript-error');
    const retry = !!(err && [...err.querySelectorAll('button')].some(b => /Retry/.test(b.textContent)));
    const label = err ? `error${retry ? '+Retry' : '(no Retry)'}: ${(err.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120)}` : arts ? `content(${arts} msgs)` : loadingText ? 'Loading conversation…' : document.querySelector('.companion-transcript-loading') ? 'loading-placeholder' : tr ? 'blank(transcript mounted)' : 'blank(no transcript)';
    if (label !== last) { out.push({ atMs: Date.now() - t0, label }); last = label; }
    if (err || arts || Date.now() - t0 > timeout) return resolve({ timeline: out, timedOut: !(err || arts) });
    setTimeout(tick, 100);
  };
  tick();
});

// Runs in the page: polls every 16 ms until the wanted state shows, records the state at ~300 ms after the tap.
const POLL = ({ tAct, timeout, want, expect }) => new Promise(resolve => {
  const read = () => {
    const tr = document.querySelector('.thread-transcript');
    const arts = tr ? [...tr.querySelectorAll('article[data-message-id]')] : [];
    const ids = arts.map(a => a.getAttribute('data-message-id'));
    const loading = !!document.querySelector('.companion-transcript-loading');
    const error = !!document.querySelector('.companion-transcript-error');
    const empty = !!document.querySelector('.companion-transcript-empty');
    const status = (document.querySelector('.companion-transcript-status') || {}).textContent || '';
    const text = tr ? tr.textContent || '' : '';
    const matches = !expect || text.includes(expect);
    const banner = document.querySelector('.companion-banner');
    const label = error ? 'error' : empty ? 'empty' : arts.length && matches ? `content(${arts.length} msgs)` : arts.length ? `STALE-content(${arts.length} msgs, expected text missing)` : loading ? 'loading-placeholder' : tr ? 'blank(transcript mounted, 0 msgs)' : 'blank(no transcript)';
    return { label, arts: arts.length, dupIds: ids.length - new Set(ids).size, loading, error, empty, status, matches, bannerState: banner ? banner.getAttribute('data-state') : null };
  };
  const ok = s => want === 'content' ? s.arts > 0 && !s.loading && s.matches : want === 'error' ? s.error : want === 'empty' ? s.empty : false;
  let at300 = null, first = null; const t0 = Date.now();
  const tick = () => {
    const now = Date.now(), s = read();
    if (!at300 && now >= tAct + 300) at300 = { ...s, t: now };
    if (!first && s.arts > 0 && s.matches) first = { ...s, t: now };
    if (ok(s)) return resolve({ tReady: now, at300: at300 || { ...s, t: now }, final: s, firstMessageAt: first && first.t, timedOut: false });
    if (now - t0 > timeout) return resolve({ tReady: null, at300: at300 || { ...s, t: now }, final: s, firstMessageAt: first && first.t, timedOut: true });
    setTimeout(tick, 16);
  };
  tick();
});

async function runDevice({ pw, deviceKey, profile, servers: { main, offline }, outDir, onlySteps }) {
  const dev = DEVICES[deviceKey];
  const dir = join(outDir, `${deviceKey}-${profile}`);
  rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, 'screenshots'), { recursive: true });
  const timingsPath = join(dir, 'timings.jsonl');
  const lines = []; const emit = o => lines.push(JSON.stringify(o));
  const browser = await pw.webkit.launch();
  const steps = [], consoleErrors = [], findings = [];

  async function newCtx(videoName) {
    const vdir = join(dir, `.video-${videoName}`); mkdirSync(vdir, { recursive: true });
    const ctx = await browser.newContext({ viewport: dev.viewport, deviceScaleFactor: dev.deviceScaleFactor, hasTouch: true, isMobile: true, recordVideo: { dir: vdir, size: dev.viewport } });
    await ctx.addInitScript(INIT);
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push({ t: Date.now(), text: m.text().slice(0, 300) }); });
    page.on('pageerror', e => consoleErrors.push({ t: Date.now(), text: 'pageerror: ' + String(e).slice(0, 300) }));
    return { ctx, page, vdir, videoName };
  }
  async function closeCtx(c, finalName) {
    const v = c.page.video(); await c.ctx.close();
    try { renameSync(await v.path(), join(dir, finalName)); } catch (e) { console.error('video rename failed', e.message); }
    rmSync(c.vdir, { recursive: true, force: true });
  }
  const shot = (page, name) => page.screenshot({ path: join(dir, 'screenshots', `${name}.png`) }).catch(e => console.error('shot failed', name, e.message));
  const rowsVisible = page => page.locator('.companion-row').first().waitFor({ state: 'visible', timeout: 60000 });
  const row = (page, title) => page.locator('.companion-row', { has: page.locator(`strong[title="${title}"]`) }).first();

  async function back(page, name) {
    const t0 = Date.now();
    const btn = page.locator('button[aria-label="Back to threads"], button[aria-label="Close conversation"], button[aria-label="Close thread"]').first();
    await btn.tap({ timeout: 10000 });
    let ok = true; try { await rowsVisible(page); } catch { ok = false; }
    await sleep(700);
    emit({ kind: 'back', name, t: t0, listVisible: ok, ms: Date.now() - t0 });
    await shot(page, `${name}-after-back`);
    if (!ok) findings.push(`${name}: thread list not visible after back`);
  }

  /** Taps via `doTap`, polls the DOM, screenshots at 300 ms and at content. Returns the step record. */
  async function step(page, name, doTap, { want = 'content', expect, timeout = 45000, note } = {}) {
    const logFrom = await page.evaluate(() => window.__nbLog.length);
    const tStart = Date.now();
    await doTap();
    const tAct = Date.now();
    const poll = page.evaluate(POLL, { tAct, timeout, want, expect });
    const wait = tAct + 300 - Date.now(); if (wait > 0) await sleep(wait);
    const tShot = Date.now(); await shot(page, `${name}-300ms`);
    const r = await poll;
    await shot(page, `${name}-${want === 'content' ? 'content' : want}`);
    const s = { kind: 'step', name, want, tStart, tAct, tShot, tReady: r.tReady, msToContent: r.tReady ? r.tReady - tAct : null, firstMessageMs: r.firstMessageAt ? r.firstMessageAt - tAct : null,
      at300: r.at300.label, at300Msgs: r.at300.arts, at300Status: r.at300.status, final: r.final.label, finalStatus: r.final.status, dupIds: r.final.dupIds, bannerState: r.final.bannerState, timedOut: r.timedOut, logFrom, note };
    steps.push(s); emit(s);
    if (r.timedOut) findings.push(`${name}: never reached ${want} within ${timeout} ms; final state ${r.final.label}`);
    if (r.final.dupIds > 0) findings.push(`${name}: DUPLICATE data-message-id in transcript (${r.final.dupIds})`);
    if (/STALE/.test(r.at300.label) || /STALE/.test(r.final.label)) findings.push(`${name}: transcript showed another thread's messages (stale)`);
    return s;
  }
  const flushEvents = async (page, tag) => { const evs = await page.evaluate(() => window.__nbLog.splice(0)); for (const e of evs) emit({ ...e, kind: 'event', fkind: e.kind, phase: tag }); };

  const want = id => !onlySteps || onlySteps.includes(id);

  // Warm the vite dev server (module transforms are cached server-side) so S1 measures the app, not the first-ever transform. Browser cache is NOT shared with the measured fresh context.
  { const w = await browser.newContext({ viewport: dev.viewport }); const wp = await w.newPage(); await wp.goto(`http://127.0.0.1:${main.port}/`); await wp.locator('.companion-row').first().waitFor({ timeout: 90000 }).catch(() => {}); await w.close(); }
  // ---------- main context: S1, S3, S4, S5 ----------
  if (want('s1') || want('s3') || want('s4') || want('s5')) {
    const c = await newCtx('main'); const { page } = c;
    const base = `http://127.0.0.1:${main.port}/`;
    // S1 cold load -> dashboard content (fresh context = no cache, no localStorage).
    const t0 = Date.now();
    await page.goto(base, { waitUntil: 'commit' });
    const tAct = t0;
    const boot = page.evaluate(({ tAct }) => new Promise(res => { const t = () => { if (document.querySelector('.companion-row')) return res(Date.now()); setTimeout(t, 16); }; t(); }), { tAct });
    await sleep(300); await shot(page, 'S1-cold-launch-300ms');
    const tRows = await boot; await shot(page, 'S1-cold-launch-content');
    const s1 = { kind: 'step', name: 'S1-cold-launch', want: 'dashboard', tStart: t0, tAct, tReady: tRows, msToContent: tRows - tAct, at300: 'n/a (dashboard)', final: 'dashboard rows visible', logFrom: 0 };
    steps.push(s1); emit(s1);
    await sleep(1500);
    // View-cache probe: what happened to the encrypted disk cache in this harness.
    const probe = await page.evaluate(() => ({ tauriInternals: typeof window.__TAURI_INTERNALS__, viewCache: window.__nbLog.filter(e => /^view_cache|^launch_cache/.test(e.ev)).map(e => ({ ev: e.ev, op: e.op, reason: e.reason, hit: e.hit })) }));
    emit({ kind: 'view_cache_probe', ...probe });
    const vcErrors = probe.viewCache.filter(e => e.ev === 'view_cache.error');
    writeFileSync(join(dir, 'view-cache-probe.json'), JSON.stringify({ tauriInternals: probe.tauriInternals, errorCount: vcErrors.length, ops: [...new Set(vcErrors.map(e => e.op))], sampleReason: vcErrors[0]?.reason ?? null, events: probe.viewCache.slice(0, 40) }, null, 2));

    if (want('s3')) {
      await step(page, 'S3-master-chief', () => page.locator('.companion-nav-tile', { hasText: 'Master Chief' }).first().tap(), { expect: T.MC.first });
      await sleep(1000);
      await back(page, 'S3-master-chief');
    }
    if (want('s4') || want('s5')) {
      await step(page, 'S4-open-thread-A', () => row(page, T.A.title).tap(), { expect: T.A.first });
      await sleep(1000); await back(page, 'S4-open-thread-A');
    }
    if (want('s5')) {
      for (let i = 1; i <= 5; i++) {
        await step(page, `S5-reopen-A-${i}`, () => row(page, T.A.title).tap(), { expect: T.A.first });
        await sleep(1000); await back(page, `S5-reopen-A-${i}`);
      }
      for (let i = 1; i <= 3; i++) {
        await step(page, `S5-alternate-B-${i}`, () => row(page, T.B.title).tap(), { expect: T.B.first });
        await sleep(1000); await back(page, `S5-alternate-B-${i}`);
        await step(page, `S5-alternate-A-${i}`, () => row(page, T.A.title).tap(), { expect: T.A.first });
        await sleep(1000); await back(page, `S5-alternate-A-${i}`);
      }
    }
    await sleep(500);
    await flushEvents(page, 'main');
    emit({ kind: 'note', text: 'S10 (genuinely empty thread): skipped, the fixture has no thread with zero messages (every fixture thread has a user and assistant message; thread-sheet-stack only strips transcripts of unopened threads, which is the not-loaded state, not "No messages yet.")' });
    await closeCtx(c, 'recording.webm');
  }

  // ---------- offline context: S8 (+ calibration on the main server) ----------
  let s8Note = null;
  if (want('s8')) {
    // Calibration: how many snapshot calls succeed before thread A shows content (online fixture, same flow as S8).
    const cal = await newCtx('cal'); let k = null;
    try {
      await cal.page.goto(`http://127.0.0.1:${main.port}/`, { waitUntil: 'commit' });
      await rowsVisible(cal.page);
      await row(cal.page, T.A.title).tap();
      const cr = await cal.page.evaluate(POLL, { tAct: Date.now(), timeout: 60000, want: 'content', expect: T.A.first });
      // Calls STARTED by the time content showed (the offline knob counts started calls; a superseded call is still a call). Wait for the slow ones to end so they have an event.
      await sleep(Number(LATENCY[profile].split('-')[1]) + 1500);
      k = await cal.page.evaluate(tc => window.__nbLog.filter(e => e.ev === 'fetch_timing' && e.name === 'companion_snapshot' && e._t - e.ms <= tc + 50).length, cr.tReady);
    } finally { await cal.ctx.close(); rmSync(cal.vdir, { recursive: true, force: true }); }
    const off = await offline(k);
    s8Note = `OFFLINE_AFTER=${k} (calibrated: ${k} snapshot calls had started when thread A showed content)`;
    emit({ kind: 'note', text: s8Note });
    const c = await newCtx('s8'); const { page } = c;
    await page.goto(`http://127.0.0.1:${off.port}/`, { waitUntil: 'commit' });
    await rowsVisible(page);
    await step(page, 'S8-open-A-online', () => row(page, T.A.title).tap(), { expect: T.A.first });
    await sleep(1000); await back(page, 'S8-open-A-online');
    // Grace window: the fixture is offline now but the connection state is still 'ok' for 60 s. Open a never-loaded thread (B) right away and record what the pane shows over time.
    {
      const sampler = page.evaluate(SAMPLE, { timeout: 90000 });
      const sB = await step(page, 'S8-open-never-loaded-B-grace', () => row(page, T.B.title).tap(), { want: 'error', expect: T.B.first, timeout: 90000, note: 'never-loaded thread opened inside the 60 s grace window right after the fixture went offline: expect Loading conversation… then the error with Retry' });
      const g = await sampler;
      emit({ kind: 'grace-timeline', ...g, bannerAtError: sB.bannerState });
      const last = g.timeline.at(-1)?.label || '';
      if (g.timedOut) findings.push('S8 grace: pane never left the loading state within 90 s (ENDLESS SPINNER); timeline ' + JSON.stringify(g.timeline));
      else if (!/^error\+Retry/.test(last)) findings.push('S8 grace: pane ended as "' + last + '" instead of the error with Retry');
      if (!g.timeline.some(x => /Loading conversation/.test(x.label)) && !g.timeline.some(x => /loading-placeholder/.test(x.label))) findings.push('S8 grace: no loading state was ever shown; timeline ' + JSON.stringify(g.timeline));
      await shot(page, 'S8-open-never-loaded-B-grace-settled');
      await sleep(500); await back(page, 'S8-open-never-loaded-B-grace');
    }
    // Wait for the connection to go down (CONNECTION_GRACE_MS = 60 s of failures) and the dashboard to say so.
    const tDown0 = Date.now();
    const down = await page.evaluate(() => new Promise(res => { const t0 = Date.now(); const t = () => { const b = document.querySelector('.companion-banner[data-state="down"]'); if (b) return res({ ms: Date.now() - t0, text: b.textContent.slice(0, 200) }); if (Date.now() - t0 > 120000) return res(null); setTimeout(t, 250); }; t(); }));
    emit({ kind: 'offline-indicator', waitedMs: Date.now() - tDown0, banner: down });
    if (!down) findings.push('S8: no offline banner (.companion-banner[data-state=down]) appeared within 120 s of the fixture going offline');
    await sleep(500); await shot(page, 'S8-dashboard-offline');
    await step(page, 'S8-reopen-A-offline', () => row(page, T.A.title).tap(), { expect: T.A.first, note: 'connection down; content must stay with an offline indication' });
    await shot(page, 'S8-reopen-A-offline-settled');
    const aOff = await page.evaluate(() => ({ status: (document.querySelector('.companion-transcript-status') || {}).textContent || '', banner: !!document.querySelector('.companion-banner[data-state="down"]'), bodyHasOffline: /not respond|offline|can.t reach|couldn.t reach/i.test(document.body.innerText) }));
    emit({ kind: 'offline-indication-A', ...aOff });
    if (!aOff.status && !aOff.banner && !aOff.bodyHasOffline) findings.push('S8: reopened thread A offline shows content but no offline indication');
    await sleep(500); await back(page, 'S8-reopen-A-offline');
    const sC = await step(page, 'S8-open-never-loaded-C', () => row(page, T.C.title).tap(), { want: 'error', expect: T.C.first, timeout: 90000, note: 'never-loaded thread while offline: expect "Couldn\'t load this conversation" + Retry, not blank/endless loading' });
    const retry = await page.locator('.companion-transcript-error button', { hasText: 'Retry' }).count();
    emit({ kind: 'retry-button', count: retry });
    if (!retry) findings.push('S8: never-loaded thread C shows no Retry button');
    await sleep(500); await shot(page, 'S8-open-never-loaded-C-settled');
    await flushEvents(page, 's8');
    await closeCtx(c, 'recording-s8-offline.webm');
  }

  await browser.close();
  emit({ kind: 'console-errors', errors: consoleErrors.slice(0, 50), total: consoleErrors.length });
  writeFileSync(timingsPath, lines.join('\n') + '\n');
  return { dir, deviceKey, profile };

  async function offline(k) { const s = await startVite({ VITE_COMPANION_FIXTURE_LATENCY: LATENCY[profile], VITE_COMPANION_FIXTURE_OFFLINE_AFTER: String(k) }); return s; }
}

// ---------- analysis ----------
function analyse({ dir, deviceKey, profile }) {
  const recs = readFileSync(join(dir, 'timings.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const stepsAll = recs.filter(r => r.kind === 'step');
  const events = recs.filter(r => r.kind === 'event');
  const snaps = events.filter(e => e.ev === 'fetch_timing' && e.name === 'companion_snapshot').map(e => ({ end: e._t, start: e._t - e.ms, ms: e.ms, ok: e.ok, kind: e.fkind, reason: e.reason, error: e.error, superseded: e.superseded === true }));
  const navs = events.filter(e => e.ev === 'nav_timing');
  // Group steps into sequential windows per phase (main steps then S8 steps each end at the next step start).
  const rows = []; const findings = [];
  for (let i = 0; i < stepsAll.length; i++) {
    const s = stepsAll[i], next = stepsAll[i + 1];
    const wStart = s.tAct, wEnd = next ? next.tAct : Infinity;
    const inWin = snaps.filter(f => f.end >= wStart && f.end < wEnd);
    const overlAll = snaps.filter(f => f.end > wStart && f.start < wEnd);
    const overl = overlAll.filter(f => !f.superseded);  // 5 ms epsilon below: ms are performance.now deltas, _t is Date.now, so back-to-back fetches can appear to touch
    let maxConc = 0;
    const pts = [wStart, ...overl.flatMap(f => [f.start, f.end - 1])].filter(t => t >= wStart && t < wEnd);
    for (const p of pts) maxConc = Math.max(maxConc, snaps.filter(f => !f.superseded && f.start + 5 <= p && f.end - 5 > p).length);
    // Transport overlap: every request on the wire, including superseded ones whose reply the engine ignores (the native transport cannot abort them).
    let maxTransport = 0;
    for (const p of [wStart, ...overlAll.flatMap(f => [f.start, f.end - 1])].filter(t => t >= wStart && t < wEnd)) maxTransport = Math.max(maxTransport, snaps.filter(f => f.start + 5 <= p && f.end - 5 > p).length);
    const nav = navs.filter(n => n._t >= s.tAct && n._t < wEnd && n.state === 'content' && (s.name.startsWith('S1') ? n.surface === 'mobile.boot' : n.surface === 'mobile.thread'))[0];
    const navAny = navs.filter(n => n._t >= s.tAct && n._t < wEnd && n.surface === (s.name.startsWith('S1') ? 'mobile.boot' : 'mobile.thread'));
    const kinds = {}; for (const f of inWin) kinds[`${f.kind ?? (f.ok ? '?' : 'FAIL')}`] = (kinds[`${f.kind ?? (f.ok ? '?' : 'FAIL')}`] || 0) + 1;
    const states = navAny.map(n => `${n.state}@${n.ms}ms${n.source ? `(${n.source})` : ''}`).join(', ');
    rows.push({ ...s, fetchCount: inWin.length, fetchKinds: kinds, fetchFailed: inWin.filter(f => !f.ok && !f.superseded).length, fetchSuperseded: inWin.filter(f => f.superseded).length, maxConc, maxTransport, navMs: nav?.ms ?? null, source: nav?.source ?? navAny.find(n => n.source)?.source ?? '-', navStates: states });
    if (maxConc > 1) findings.push(`${s.name}: ${maxConc} applicable snapshot fetches in flight at once`);
    if (/^S5/.test(s.name) && !/alternate-B-1$/.test(s.name) && !/^content/.test(s.at300 || '')) findings.push(`${s.name}: reopen did NOT show messages at 300 ms (${s.at300}); content after ${s.msToContent} ms`);
  }
  const fromStep = recs.filter(r => r.kind === 'step').flatMap(s => []);
  const stepFindings = []; // dup/stale/timeouts were pushed at run time; recompute from records
  for (const s of stepsAll) { if (s.timedOut) stepFindings.push(`${s.name}: never reached ${s.want} (final ${s.final})`); if (s.dupIds > 0) stepFindings.push(`${s.name}: duplicate message ids (${s.dupIds})`); if (/STALE/.test(`${s.at300} ${s.final}`)) stepFindings.push(`${s.name}: stale transcript from another thread`); }
  for (const r of recs) { if (r.kind === 'back' && !r.listVisible) stepFindings.push(`${r.name}: thread list not visible after back`); }
  const probe = existsSync(join(dir, 'view-cache-probe.json')) ? JSON.parse(readFileSync(join(dir, 'view-cache-probe.json'), 'utf8')) : null;
  const note = recs.filter(r => r.kind === 'note').map(r => r.text);
  const offInd = recs.find(r => r.kind === 'offline-indicator'), offA = recs.find(r => r.kind === 'offline-indication-A'), retry = recs.find(r => r.kind === 'retry-button');
  const ce = recs.find(r => r.kind === 'console-errors'); const grace = recs.find(r => r.kind === 'grace-timeline');
  return { grace, rows, findings: [...new Set([...stepFindings, ...findings])], probe, note, offInd, offA, retry, ce, snaps, deviceKey, profile, dir };
}

const fmt = v => v == null ? '-' : v;
function writeRunSummary(a) {
  const dev = DEVICES[a.deviceKey];
  const L = [];
  L.push(`# Headless mobile navigation: after / ${a.deviceKey} / ${a.profile}`, '');
  L.push(`SUBSTITUTE harness, not device proof. Real mobile UI code (packages/app/src/mobile/MobileApp.tsx via apps/native vite.ios.config.ts) on the offline fixture, driven by Playwright WebKit (${dev.label}, hasTouch/isMobile). Fixture: SCENARIO=thread-sheet-stack, VITE_COMPANION_FIXTURE_LATENCY=${LATENCY[a.profile]} ms, STALL=0. Working tree git HEAD ${safe('git rev-parse --short HEAD')} (+ uncommitted changes).`, '');
  L.push('Harness differences vs the simulator build: no native shell (web thread list, web conversation screen, web "Back to threads"), no Tauri bridge (view cache is NOT exercised, see below), WebKit desktop-engine on macOS, fixture client in the page (no relay).', '');
  L.push('## Disk view cache in this harness', '');
  if (a.probe) L.push(`window.__TAURI_INTERNALS__ is ${a.probe.tauriInternals}. \`nativeViewCacheInvoke\` calls \`tauriInvoke\`, which throws in a plain browser: ${a.probe.errorCount} \`view_cache.error\` nav-timing events in the first seconds (ops: ${a.probe.ops.join(', ')}), reason: \`${a.probe.sampleReason}\`. So only in-memory retention is exercised; relaunch-from-disk cannot be shown here and was not faked.`, '');
  L.push('## Per-step table', '');
  L.push('seen@300 = transcript state 300 ms after the tap (screenshots/<step>-300ms.png). ms to content = tap to first transcript message (16 ms DOM poll). nav ms/source = nav-timing `mobile.thread` content event. fetches = companion_snapshot calls that ended between this tap and the next step\'s tap (kinds: full/delta/unchanged). max conc = most snapshot fetches in flight at once during the step.', '');
  L.push('| step | seen @300 ms | ms to content | nav ms | source | nav states | fetches (kinds) | max concurrent |', '|---|---|---|---|---|---|---|---|');
  for (const r of a.rows) L.push(`| ${r.name} | ${r.at300} | ${fmt(r.msToContent)}${r.timedOut ? ' (TIMEOUT)' : ''} | ${fmt(r.navMs)} | ${r.source} | ${r.navStates || '-'} | ${r.fetchCount} (${Object.entries(r.fetchKinds).map(([k, v]) => `${k}:${v}`).join(' ') || '-'}${r.fetchFailed ? ` failed:${r.fetchFailed}` : ''}${r.fetchSuperseded ? ` superseded:${r.fetchSuperseded}` : ''}) | ${r.maxConc} (transport ${r.maxTransport}) |`);
  L.push('');
  const s8 = a.rows.filter(r => r.name.startsWith('S8'));
  if (s8.length) {
    L.push('## S8 offline', '');
    L.push(`- ${a.note.find(n => n.startsWith('OFFLINE_AFTER')) || ''}`);
    L.push(`- Offline banner on the dashboard: ${a.offInd?.banner ? `appeared after ${a.offInd.waitedMs} ms (connection goes down after the 60 s grace): "${a.offInd.banner.text.replace(/\s+/g, ' ').trim()}"` : 'NOT SEEN'}`);
    L.push(`- Reopen A while offline: seen@300 = ${s8.find(r => r.name === 'S8-reopen-A-offline')?.at300}, status line "${a.offA?.status || ''}", banner=${a.offA?.banner}`);
    const gt = a.grace;
    L.push(`- Grace window (fixture offline, connection still 'ok'): never-loaded thread B opened right after the fixture went offline; pane timeline: ${gt ? gt.timeline.map(x => `${x.atMs} ms: ${x.label}`).join(' -> ') : 'not recorded'}${gt?.timedOut ? ' (TIMED OUT: endless spinner)' : ''}`);
    const c = s8.find(r => r.name === 'S8-open-never-loaded-C');
    L.push(`- Never-loaded thread C: seen@300 = ${c?.at300}; error state after ${fmt(c?.msToContent)} ms; Retry button count = ${a.retry?.count}`, '');
  }
  L.push('## S10 empty thread', '', 'Skipped: the fixture has no thread with zero messages, so "No messages yet." cannot be reached with it.', '');
  L.push('## Findings / contradictions', '');
  L.push(...(a.findings.length ? a.findings.map(f => `- ${f}`) : ['- none detected by the automatic checks']), '');
  if (a.ce?.total) L.push(`Console errors during the run: ${a.ce.total} (first: ${a.ce.errors[0]?.text})`, '');
  L.push('Files: timings.jsonl (steps + every nav_timing/fetch_timing event with a wall-clock `_t`), screenshots/, recording.webm' + (s8.length ? ', recording-s8-offline.webm' : ''), '');
  writeFileSync(join(a.dir, 'summary.md'), L.join('\n'));
}
function safe(cmd) { try { return execSync(cmd, { cwd: repo }).toString().trim(); } catch { return '?'; } }

function parseBefore(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const l of readFileSync(path, 'utf8').split('\n')) {
    if (!l.startsWith('| S')) continue;
    const c = l.split('|').map(x => x.trim());
    const fetches = (c[6] || '').split(',')[0];
    const nav = (c[4] || '').match(/^(\d+)/);
    out[c[1].replace(/ \(tap retried.*$/, '')] = { at300: c[2], ui: c[3], nav: nav ? nav[1] : '-', fetches };
  }
  return out;
}
function writeTopSummary(all) {
  const L = [];
  L.push('# Navigation cache: after (headless WebKit) vs before (iOS simulator)', '');
  L.push('**before = iOS simulator build at HEAD 2234d4c (XCUITest, native shell, real WKWebView); after = headless WebKit on the working tree (Playwright, web thread list, no native shell, no Tauri bridge). Different harness: compare shapes (is content there at 300 ms, how many fetches, how many in flight), not exact milliseconds. This is a substitute, not device proof.**', '');
  L.push('Disk view cache: not available in this harness (no `window.__TAURI_INTERNALS__`; every `view_cache_*` call throws and is logged as `view_cache.error`), so only in-memory retention is exercised and relaunch-from-disk (simulator S2/S7) is NOT covered. Nothing was faked.', '');
  for (const a of all) {
    const key = `${a.deviceKey}-${a.profile}`;
    const before = parseBefore(join(repo, `docs/verification/nav-cache/before/${key}/summary.md`));
    const has = Object.keys(before).length > 0;
    L.push(`## ${key}  (latency ${LATENCY[a.profile]} ms${has ? '' : '; no matching before run'}${a.profile === 'fast' ? '; before-fast used 100-300 ms' : a.profile === 'realistic' ? '; before used 3500-4900 ms' : ''})`, '');
    L.push('| step | before: state @300ms | before: UI ms | before: nav ms | before: snapshot fetches | after: seen @300ms | after: ms to content | after: nav ms | after: source | after: fetches | after: max concurrent |', '|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of a.rows) { const b = before[r.name] || {}; L.push(`| ${r.name} | ${b.at300 || '-'} | ${b.ui || '-'} | ${b.nav || '-'} | ${b.fetches || '-'} | ${r.at300} | ${fmt(r.msToContent)} | ${fmt(r.navMs)} | ${r.source} | ${r.fetchCount} | ${r.maxConc} |`); }
    L.push('');
    L.push('Findings: ' + (a.findings.length ? '' : 'none detected by the automatic checks'));
    for (const f of a.findings) L.push(`- ${f}`);
    L.push('');
  }
  L.push('## Headline', '');
  L.push('| run | S4 first open ms | S5 reopen A median ms | reopens showing content @300 ms | max concurrent fetches (any step) | S8 offline keeps content | S8 never-loaded -> error+Retry |', '|---|---|---|---|---|---|---|');
  for (const a of all) {
    const reo = a.rows.filter(r => /^S5/.test(r.name)); const ms = reo.map(r => r.msToContent).filter(x => x != null).sort((x, y) => x - y);
    const med = ms.length ? ms[Math.floor(ms.length / 2)] : '-';
    const at300 = reo.filter(r => /^content/.test(r.at300)).length;
    const s4 = a.rows.find(r => r.name === 'S4-open-thread-A');
    const aOff = a.rows.find(r => r.name === 'S8-reopen-A-offline'), cErr = a.rows.find(r => r.name === 'S8-open-never-loaded-C');
    L.push(`| ${a.deviceKey}-${a.profile} | ${fmt(s4?.msToContent)} | ${med} | ${at300}/${reo.length} | ${Math.max(0, ...a.rows.map(r => r.maxConc))} | ${aOff ? (/^content/.test(aOff.at300) && /^content/.test(aOff.final) ? 'yes' : 'NO (' + aOff.at300 + ')') : '-'} | ${cErr ? (cErr.final === 'error' && a.retry?.count ? `yes (${cErr.msToContent} ms)` : 'NO (' + cErr.final + ')') : '-'} |`);
  }
  L.push('', 'Re-run: `node scripts/tests/nav-bench/headless-mobile.mjs` (see the header of that file for the Playwright setup).', '');
  writeFileSync(join(outRoot, 'summary.md'), L.join('\n'));
}

// ---------- main ----------
const pw = await loadPlaywright();
const onlySteps = arg('steps', 'all') === 'all' ? null : arg('steps').split(',');
mkdirSync(outRoot, { recursive: true });
const results = [];
if (process.argv.includes('--analyse-only')) {
  for (const profile of profiles) for (const deviceKey of devices) results.push({ dir: join(outRoot, `${deviceKey}-${profile}`), deviceKey, profile });
} else try {
  for (const profile of profiles) {
    const main = await startVite({ VITE_COMPANION_FIXTURE_LATENCY: LATENCY[profile] });
    console.log(`[${profile}] vite on ${main.port}`);
    const rs = await Promise.all(devices.map(deviceKey => runDevice({ pw, deviceKey, profile, servers: { main }, outDir: outRoot, onlySteps }).then(r => { console.log(`[${profile}/${deviceKey}] done`); return r; })));
    results.push(...rs);
    main.stop();
  }
} finally { stopAll(); }
const analysed = results.map(analyse);
for (const a of analysed) writeRunSummary(a);
writeTopSummary(analysed);
console.log('wrote', outRoot);
