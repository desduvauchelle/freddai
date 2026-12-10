// Shared helpers: Playwright from the global @playwright/cli install, Chromium from the local playwright cache,
// and a mocked Tauri IPC (same technique as packages/app/tests/browser/*.browser.mjs) serving fixture threads.
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
export const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright');
export const URL = process.env.FREDDAI_URL || 'http://localhost:1420/';
export const OUT = URL_('.', import.meta.url);
function URL_(p, b) { return new globalThis.URL(p, b).pathname; }
export function chromePath() {
  const root = `${process.env.HOME}/Library/Caches/ms-playwright`;
  const dirs = fs.readdirSync(root).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => b.slice(9) - a.slice(9));
  for (const d of dirs) { const p = `${root}/${d}/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`; if (fs.existsSync(p)) return p; }
  throw new Error('no chromium in ms-playwright cache');
}
export function initMock() {
  const now = Math.floor(Date.now() / 1000);
  const mk = (id, title, status, n, extra = {}) => ({ id, project: 'p', account: 'a', title, status, updated: now - n, read_at: status === 'done' ? now - n : null, provider_id: null, messages: [{ id: id + 'm1', role: 'user', text: 'Hello ' + title }, { id: id + 'm2', role: 'assistant', text: 'Working on ' + title + '.' }], pending: null, error: null, ...extra });
  const db = { accounts: [{ id: 'a', name: 'Claude', provider: 'claude', color: '#c96442' }],
    projects: [{ id: 'p', name: 'freddai', path: '/offline', color: '#7c5cff', policy: 'inherit', account: 'a', last: null }],
    sessions: [mk('t1', 'Fix the login redirect', 'done', 10), mk('t2', 'Refactor billing module', 'done', 20), mk('t3', 'Write release notes', 'running', 5), mk('t4', 'Audit dependencies', 'done', 40)],
    preferences: { last: null } };
  window.__cbn = 0; window.__cbs = {}; window.__ls = {}; window.__db = db;
  window.__emit = (event, payload) => Object.values(window.__ls).filter(l => l.event === event).forEach(l => window.__cbs[l.handler]?.({ event, id: l.id, payload })); window.__rev = 1; window.__calls = [];
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }, transformCallback: cb => { const id = ++window.__cbn; window.__cbs[id] = cb; return id; },
    invoke: async (cmd, args) => {
      if (cmd.startsWith('satellite_')) return false;
      if (cmd === 'platform') return 'macos';
      if (cmd === 'plugin:event|listen') { const id = ++window.__cbn; window.__ls[id] = { event: args.event, handler: args.handler, id }; return id; }
      if (cmd === 'plugin:event|unlisten') { delete window.__ls[args.eventId]; return null; }
      if (cmd.startsWith('plugin:event|')) return 1;
      if (cmd === 'provider_installations') return [];
      if (cmd === 'updater_state') return { state: 'idle' };
      if (cmd === 'snapshot') return JSON.parse(JSON.stringify(window.__db));
      if (cmd === 'snapshot_since') return { ...JSON.parse(JSON.stringify(window.__db)), full: true, revision: ++window.__rev, hostId: 'verify' };
      window.__calls.push(cmd);
      const s = a => window.__db.sessions.find(x => x.id === a);
      if (cmd === 'launch' || cmd === 'queue_message') {
        const t = s(args.existing || args.session); const text = args.prompt;
        if (t) { t.messages.push({ id: 'u' + Math.random(), role: 'user', text }); t.status = 'running'; t.updated = Math.floor(Date.now() / 1000); }
        return t ? t.id : 't1';
      }
      if (cmd === 'stage_attachments') return args.paths.map((p, i) => ({ id: 'att' + i + Math.random(), name: p.split('/').pop(), bytes: 20480, mime: 'application/pdf', sha256: 'x' + i + Math.random() }));
      if (cmd === 'stop') { const t = s(args.session); if (t) t.status = 'done'; return null; }
      if (cmd === 'mark_read') { const t = s(args.thread); if (t) t.read_at = args.at; return null; }
      if (cmd === 'updater_state') return { state: 'idle' };
      return null;
    } };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (event, id) => { delete window.__ls[id]; } };
}
export async function open(browser, name, { video = true, w = 1440, h = 900 } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, recordVideo: video ? { dir: OUT + 'tmp-' + name, size: { width: w, height: h } } : undefined });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) page.errors.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
  page.on('pageerror', e => page.errors.push('pageerror: ' + String(e).slice(0, 300)));
  await page.addInitScript(initMock);
  await page.goto(URL);
  await page.waitForTimeout(1500);
  const back = page.getByRole('button', { name: 'Back to threads', exact: true });
  if (await back.count()) { await back.click(); await page.keyboard.press('Escape'); }
  return { ctx, page, name };
}
export async function burst(page, name, trigger) {
  const t0 = Date.now(); const shots = [];
  const shot = async (label, at) => { const wait = at - (Date.now() - t0); if (wait > 0) await page.waitForTimeout(wait); await page.screenshot({ path: `${OUT}${name}-${label}.png` }); };
  await trigger(); const t1 = Date.now(); // trigger resolved
  const rel = (ms) => async (label) => { const w = ms - (Date.now() - t1); if (w > 0) await page.waitForTimeout(w); await page.screenshot({ path: `${OUT}${name}-${label}.png` }); };
  await rel(0)('0ms'); await rel(150)('150ms'); await rel(400)('400ms');
}
export async function finish({ ctx, page, name }) {
  const v = page.video(); await ctx.close();
  if (v) { const p = await v.path(); fs.renameSync(p, `${OUT}${name}.webm`); fs.rmSync(OUT + 'tmp-' + name, { recursive: true, force: true }); }
  return page.errors;
}
