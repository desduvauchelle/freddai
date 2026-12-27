// The recorded Master Chief starts: two started tasks (one after the host's own retry) and one card for the start that failed twice.
// Needs the Vite dev server of apps/native (FREDDAI_PREVIEW_URL). Screenshots: FREDDAI_LAYOUT_SCREENSHOTS (default /tmp/freddai-chief-start).
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const fixture = `/@fs${fileURLToPath(new URL('./fixtures/master-chief.html', import.meta.url))}`;
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-chief-start';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  for (const appearance of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: appearance });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(a => { localStorage.setItem('freddai.appearance', a); }, appearance);
    await page.goto(`${base}${fixture}?transcript=chief-start&appearance=${appearance}`, { timeout: 90000, waitUntil: 'commit' });
    await page.locator('.app-titlebar').waitFor({ timeout: 90000 });
    await page.getByText('Rebuild the docs site did not start').first().waitFor({ timeout: 90000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${out}/mac-${appearance}.png` });
    const text = await page.locator('body').innerText();
    assert.equal(text.match(/Task did not start/g)?.length, 1, 'only the start that failed has a card');
    assert.match(text, /The chosen agent is not available\. Freddai tried twice\./);
    const reason = page.getByText('Freddai tried twice.').first();
    assert.ok(await reason.evaluate(el => el.scrollWidth <= el.clientWidth), 'the reason is cut off');
    const retry = page.getByText('Started after 1 attempt that did not start');
    assert.equal(await retry.count(), 1, 'the host retry is on record');
    await retry.click();
    await page.getByText('mistaken for an earlier one').waitFor({ timeout: 5000 });
    await page.screenshot({ path: `${out}/mac-${appearance}-retry-open.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('PASS');
} finally { await browser.close(); }
