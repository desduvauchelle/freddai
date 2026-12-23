import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL || undefined});
try {
  const page = await browser.newPage();
  const fixture = fileURLToPath(new URL('./fixtures/user-voice.html',import.meta.url));
  await page.setViewportSize({width:900,height:500});
  await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`);
  await page.locator('.user-message-voice').waitFor();
  const m = await page.evaluate(() => {
    const icon = document.querySelector('.user-message-voice').getBoundingClientRect();
    const text = document.querySelector('.user-message-voice').parentElement.querySelector('.user-message-preview').getBoundingClientRect();
    return {iconTop:icon.top,iconBottom:icon.bottom,textTop:text.top,textBottom:text.bottom,textHeight:text.height};
  });
  console.log(m);
  if (process.env.SHOT) await page.screenshot({path:process.env.SHOT});
  assert.ok(m.iconTop>=m.textTop-1&&m.iconBottom<=m.textBottom+1,'icon sits within the first text line, not above it');
  assert.ok(m.textHeight<30,'single-line voice message stays one line tall');
  console.log('PASS voice icon is inline.');
} finally { await browser.close(); }
