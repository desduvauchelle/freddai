const { chromium } = await import('/private/tmp/nb-pw/node_modules/playwright-core/index.mjs');
const b = await chromium.launch({ headless: true });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
await p.goto('http://127.0.0.1:14731/@fs/Users/denisduvauchelle/Documents/code/freddai/scripts/tests/scroll-repro/fixture.html?view=home&call=0&scale=live&poll=0');
await p.waitForFunction(() => window.__fixtureReady === true, null, {timeout: 90000});
for (let i = 0; i < 5; i++) { await p.evaluate(i => __host.renameProject('p7', `RENAMED-SEVEN-v${i}`), i); await p.waitForTimeout(300); }
await p.waitForTimeout(1000);
await p.locator('article.home-tile', { hasText: 'RENAMED-SEVEN-v4' }).first().locator('button[aria-label^="New thread in"]').click();
await p.waitForTimeout(1500);
console.log(await p.evaluate(() => { const e = [...document.querySelectorAll('span')].find(x => x.children.length === 0 && x.textContent === 'RENAMED-SEVEN-v4' && !x.closest('article.home-tile') && !x.className); const c = []; for (let n = e; n && c.length < 6; n = n.parentElement) c.push(n.tagName + '.' + String(n.className).slice(0, 40)); return c; }));
await b.close();
