// Attribution driver in headless Chromium (works with no display). JS-side counts/attribution only; frame timing differs from the WKWebView runner.
//   node attr.mjs --name N --query "view=home&call=0&scale=live&x=react,ids" --mode idle:10 | scroll:5 [--scrollers "sel1,sel2"] [--css a,b]
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE || '/private/tmp/nb-pw/node_modules/playwright-core/index.mjs');
const here = path.dirname(fileURLToPath(import.meta.url)); const out = path.join(here, 'out', 'attr'); mkdirSync(out, { recursive: true });
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i < 0 ? d : process.argv[i + 1]; };
const base = process.env.BASE || 'http://127.0.0.1:14731';
const name = arg('name', 'x'), query = arg('query', 'view=home&call=0&scale=live'), mode = arg('mode', 'idle:10');
const HOME = '.studio-chief-thread .chat-transcript,.studio-right', THREAD = '.thread-sheet-body .chat-transcript';
const scrollers = arg('scrollers', /view=thread/.test(query) ? THREAD : HOME).split(',').map(s => s.trim());
const b = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch({ headless: true });
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
const p = await ctx.newPage();
const errors = []; p.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); }); p.on('pageerror', e => errors.push('pageerror ' + String(e).slice(0, 300)));
await p.goto(`${base}/@fs/Users/denisduvauchelle/Documents/code/freddai/scripts/tests/scroll-repro/fixture.html?${query}`);
await p.waitForFunction(() => window.__fixtureReady, null, { timeout: 90000 });
await p.waitForTimeout(1500);
await p.evaluate(sel => { const P = window.__probe; P.startMutations(); for (const s of sel) P.trackScroller(s); P.start(); }, scrollers);
const [kind, n] = mode.split(':');
if (kind === 'idle') await p.waitForTimeout(Number(n) * 1000);
else {
  for (const sel of scrollers) {
    const r = await p.evaluate(s => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }, sel);
    if (!r) { errors.push('scroller not found ' + sel); continue; }
    await p.mouse.move(r.x, r.y);
    for (let k = 0; k < Number(n); k++) {
      const dir = k % 2 === 0 ? -1 : 1;
      for (let i = 0; i < 50; i++) { await p.mouse.wheel(0, dir * 90 * Math.exp(-i / 18)); await p.waitForTimeout(16); }
      await p.waitForTimeout(300);
    }
  }
}
const res = await p.evaluate(() => JSON.parse(JSON.stringify(window.__probe.stop())));
res.pageErrors = errors; res.attrArgs = { query, mode, scrollers };
writeFileSync(path.join(out, `${name}.json`), JSON.stringify(res));
console.log(`${name}: ok, errors=${errors.length}`, errors.slice(0, 3));
await b.close();
