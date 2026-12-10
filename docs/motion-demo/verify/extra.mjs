import { chromium, chromePath, open, finish, OUT } from './lib.mjs';
const b = await chromium.launch({ executablePath: chromePath() });
// selection bar: sample the transform right after the selection changes
{
  const s = await open(b, 'selection-bar', { w: 1920, h: 1000 }); const p = s.page;
  const bar = () => p.locator('.thread-selbar').evaluate(el => new DOMMatrix(getComputedStyle(el).transform).m42);
  const go = async i => { await p.locator('.task-row').nth(i).click(); await p.getByRole('button', { name: 'Thread actions' }).first().click(); await p.waitForTimeout(250); await p.getByRole('menuitem', { name: /Open as page/i }).click(); };
  await go(0); await p.waitForTimeout(800);
  for (const i of [1, 2]) { await go(i); const t0 = Date.now(), seq = []; for (let k = 0; k < 10; k++) { seq.push(`${Date.now() - t0}ms:${Math.round(await bar())}`); await p.waitForTimeout(40); } await p.screenshot({ path: `${OUT}selection-bar-row${i + 1}-settled.png` }); console.log('selbar ->row', i + 1, seq.join(' ')); await p.waitForTimeout(500); }
  console.log('errors', await finish(s));
}
// hover
{
  const s = await open(b, 'hover'); const p = s.page;
  const cands = await p.evaluate(() => [...document.querySelectorAll('button')].filter(e => e.offsetParent).map(e => `${e.getAttribute('data-variant')}|${e.className.slice(0, 40)}|${e.getAttribute('aria-label') || e.innerText.slice(0, 20)}`).slice(0, 25));
  console.log(cands);
  console.log('errors', await finish(s));
}
// 404 + canvas
{
  const s = await open(b, 'probe404', { video: false }); const p = s.page;
  p.on('response', r => { if (r.status() === 404) console.log('404', r.url()); });
  await p.reload(); await p.waitForTimeout(1500);
  console.log('canvas parents', await p.evaluate(() => [...document.querySelectorAll('canvas')].map(c => c.parentElement.className.slice(0, 50))));
}
await b.close();
