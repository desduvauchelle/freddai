// Fixture smoke test in headless Chromium (no focus stealing): node debug-chromium.mjs "view=home&call=1" [shot.png]
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/private/tmp/nb-pw/node_modules/playwright-core/index.mjs');
const base = process.env.BASE || 'http://127.0.0.1:14731';
const qs = process.argv[2] || 'view=home&call=0';
const b = await chromium.launch({ headless: true });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
p.on('console', m => { if (m.type() === 'error') console.log('console.error', m.text().slice(0, 300)); });
await p.goto(`${base}/@fs/Users/denisduvauchelle/Documents/code/freddai/scripts/tests/scroll-repro/fixture.html?${qs}`);
await p.waitForFunction(() => window.__fixtureReady, null, { timeout: 60000 }).catch(e => console.log('not ready', e.message));
console.log(JSON.stringify(await p.evaluate(() => ({ ready: window.__fixtureReady, fx: window.__fixture, errors: __probe.errors, unmocked: __probe.unmockedIpc, rects: ['.chat-transcript', '.studio-right'].map(s => [s, __probe.rect(s)]), dom: document.getElementsByTagName('*').length, anims: document.getAnimations().length })), null, 1));
if (process.argv[3]) await p.screenshot({ path: process.argv[3] });
await b.close();
