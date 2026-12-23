// node census.mjs "view=home&call=0&scale=live&inbox=300"  -> DOM/SVG/inbox counts after boot (parked inbox), plus error list
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/private/tmp/nb-pw/node_modules/playwright-core/index.mjs');
const b = await chromium.launch({ headless: true });
const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
await p.goto(`http://127.0.0.1:14731/@fs/Users/denisduvauchelle/Documents/code/freddai/scripts/tests/scroll-repro/fixture.html?${process.argv[2]}`);
await p.waitForFunction(() => window.__fixtureReady, null, { timeout: 120000 }).catch(e => console.log('not ready'));
console.log(JSON.stringify(await p.evaluate(() => ({ ready: window.__fixtureReady, fx: window.__fixture, errors: __probe.errors.slice(0, 5), census: __probe.census(), scoutHidden: !!document.querySelector('.scout-pane-root')?.closest('[hidden], [inert], .scout-host, [style*="display: none"]'), unmocked: Object.keys(__probe.unmockedIpc) })), null, 1));
await b.close();
