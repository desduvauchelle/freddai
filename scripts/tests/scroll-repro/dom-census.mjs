// Element census per major subtree: node dom-census.mjs "view=home&call=0&scale=live"
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/private/tmp/nb-pw/node_modules/playwright-core/index.mjs');
const base = process.env.BASE || 'http://127.0.0.1:14731';
const b = await chromium.launch({ headless: true });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
await p.goto(`${base}/@fs/Users/denisduvauchelle/Documents/code/freddai/scripts/tests/scroll-repro/fixture.html?${process.argv[2] || 'view=home&call=0&scale=live'}`);
await p.waitForFunction(() => window.__fixtureReady, null, { timeout: 90000 });
const r = await p.evaluate(() => {
  const label = e => e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
  const rows = [];
  const walk = (e, depth, path) => { const n = e.getElementsByTagName('*').length + 1; if (n >= 150 && depth <= 22) { rows.push([depth, path + ' > ' + label(e), n]); } for (const c of e.children) walk(c, depth + 1, path + (depth < 2 ? ' > ' + label(e) : '')); };
  walk(document.body, 0, '');
  return { total: document.getElementsByTagName('*').length, svg: document.getElementsByTagName('svg').length, canvas: document.getElementsByTagName('canvas').length, anims: document.getAnimations().length, infinite: document.getAnimations().filter(a => a.effect && a.effect.getComputedTiming().iterations === Infinity).length,
    pulses: [...document.querySelectorAll('*')].filter(e => /background-task-pulse|session-pulse/.test(getComputedStyle(e).animationName)).length,
    inb: document.querySelectorAll('.inb-check,.inb-switch,.inb-find-input').length, rows: rows.filter(x => x[0] >= 8).map(x => `${'  '.repeat(x[0] - 8)}${x[2]}  ${x[1].split(' > ').slice(-1)[0]}`).slice(0, 60) };
});
console.log(JSON.stringify(r, null, 1));
await b.close();
