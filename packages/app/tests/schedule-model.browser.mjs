// Run: start `pnpm --filter @freddai/native dev` (port 1420), then PLAYWRIGHT_MODULE=<path> node tests/schedule-model.browser.mjs
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.SHOTS || new URL('../../../target/schedule-model-shots/', import.meta.url).pathname;
mkdirSync(out, {recursive:true});
const url = state => 'http://127.0.0.1:1420/@fs'+new URL('./fixtures/schedule-model.html',import.meta.url).pathname+(state?`?state=${state}`:'');
const browser = await chromium.launch({headless:true,...(process.env.NO_CHANNEL?{}:{channel:process.env.PLAYWRIGHT_CHANNEL || undefined})});
try {
  const page = await browser.newPage();
  const open = async (state, width) => {
    await page.setViewportSize({width,height:900});
    await page.goto(url(state));
    await page.getByText('Schedule configuration',{exact:true}).waitFor();
    await page.waitForTimeout(300);
  };
  const noOverflow = async label => {
    const r = await page.evaluate(() => {
      const panel = document.querySelector(innerWidth<=800?'.schedule-workspace':'.schedule-configuration');
      const box = panel.getBoundingClientRect(), bad = [];
      for (const el of panel.querySelectorAll('.schedule-models *')) { const b = el.getBoundingClientRect(); if (b.width && (b.right > box.right+1 || b.left < box.left-1)) bad.push(el.tagName+'.'+el.className+' '+Math.round(b.right)+'>'+Math.round(box.right)); }
      return {docW:document.documentElement.scrollWidth, vw:innerWidth, panelW:panel.scrollWidth, panelC:panel.clientWidth, bad};
    });
    console.log(label, r);
    assert.ok(r.docW<=r.vw, label+': document must not scroll horizontally');
    assert.ok(r.panelW<=r.panelC+1, label+': panel must not scroll horizontally');
    assert.deepEqual(r.bad, [], label+': Model section content must stay inside the panel');
  };
  const shot = async (name) => { await page.locator('.schedule-models').first().scrollIntoViewIfNeeded().catch(()=>{}); await page.screenshot({path:out+name}); };
  await open(null,1440); await noOverflow('desktop'); await shot('a-desktop-two-models.png');
  await open(null,390); await noOverflow('phone'); await shot('b-phone-two-models.png');
  await open('empty',1440); await page.getByText('Uses the project’s model.').waitFor(); await noOverflow('empty'); await shot('c-empty-state.png');
  await open(null,1440);
  await page.getByRole('button',{name:'Assistant and difficulty'}).nth(1).click();
  await page.getByRole('dialog').waitFor(); await page.waitForTimeout(300);
  await page.screenshot({path:out+'d-picker-open-row2.png'});
  console.log('screenshots in', out);
} finally { await browser.close(); }
