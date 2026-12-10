// Home with Boards pinned as live widgets (offline fixture, three sizes). Needs `pnpm dev:app`.
// SHOT=/path/to.png saves a screenshot of the Home page.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1500, height: 1500 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/board-widgets.html', import.meta.url))}${process.env.QUERY || ''}`);
  const widgets = page.locator('.board-widget');
  await widgets.first().waitFor();
  assert.deepEqual(await widgets.evaluateAll(els => els.map(e => e.getAttribute('data-size'))), ['small', 'large', 'medium'], 'sorted by pinnedAt');
  const h = await page.locator('.board-widget-body').evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().height)));
  assert.deepEqual(h, [220, 600, 380]);
  const w = await widgets.evaluateAll(els => els.map(e => e.getBoundingClientRect().width));
  assert.ok(w[1] > w[0] * 1.5, `large spans two columns (${w})`);
  await page.waitForTimeout(800);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await widgets.nth(2).getByRole('button', { name: 'Small' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.board-widget')[2].getAttribute('data-size') === 'small');
  await widgets.nth(0).getByRole('button', { name: 'Unpin from Home' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.board-widget').length === 2);
  assert.deepEqual(errors, []);
  console.log('board-widgets ok');
} finally { await browser.close(); }
