// Home with Boards pinned as live widgets (offline fixture, three sizes). Needs `pnpm dev:app`.
// SHOT=/path/to.png saves a screenshot of the Home page.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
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
  const urlBefore = page.url();
  const noDetail = async (why) => {
    assert.equal(await page.getByRole('dialog').count(), 0, `no board detail (dialog) ${why}`);
    assert.equal(await page.locator('.board-view, [data-board-view]').count(), 0, `no board detail view ${why}`);
    assert.equal(page.url(), urlBefore, `url unchanged ${why}`);
  };
  // Pre-overflow inline controls are gone: only the Widget options trigger lives on the widget.
  for (const n of ['Small', 'Medium', 'Large', 'Unpin from Home', 'Unpin from home']) assert.equal(await widgets.nth(2).getByRole('button', { name: n, exact: true }).count(), 0, `no inline "${n}" button`);
  const trigger = widgets.nth(2).getByRole('button', { name: 'Widget options' });

  // Menu content: one row of five icon-only items with exact roles/names, in order. Radix portals the menu out of the widget.
  await trigger.click();
  const menu = page.getByRole('menu');
  await menu.waitFor();
  await noDetail('after opening the menu via its own trigger');
  assert.equal(await menu.getByRole('menuitem', { name: 'Open in sidebar', exact: true }).count(), 1);
  assert.equal(await menu.getByRole('menuitem', { name: 'Unpin from home', exact: true }).count(), 1);
  assert.equal(await menu.getByRole('menuitem', { name: 'Open in new page' }).count(), 0, 'no Open in new page on Home');
  for (const n of ['Small', 'Medium', 'Large']) assert.equal(await menu.getByRole('menuitemradio', { name: n, exact: true }).count(), 1, `menuitemradio ${n}`);
  assert.deepEqual(await menu.getByRole('menuitemradio').evaluateAll(els => els.map(e => e.getAttribute('aria-checked'))), ['false', 'true', 'false'], 'current size (medium) is the checked radio');
  const items = menu.locator('[role^="menuitem"]');
  assert.deepEqual(await items.evaluateAll(els => els.map(e => `${e.getAttribute('role')}:${e.getAttribute('aria-label')}`)),
    ['menuitem:Open in sidebar', 'menuitemradio:Small', 'menuitemradio:Medium', 'menuitemradio:Large', 'menuitem:Unpin from home'], 'five icon items in order');
  const boxes = await items.evaluateAll(els => els.map(e => { const r = e.getBoundingClientRect(); return { x: r.x, w: r.width, h: r.height, cy: r.y + r.height / 2, text: e.textContent, icon: !!e.querySelector('svg') }; }));
  for (const b of boxes) { assert.ok(b.w > 0 && b.h > 0, 'item visible'); assert.equal(b.text, '', 'icon-only'); assert.ok(b.icon, 'has an icon'); }
  assert.ok(boxes.every(b => Math.abs(b.cy - boxes[0].cy) <= 1), `single row (centres ${boxes.map(b => b.cy)})`);
  assert.ok(boxes.every((b, i) => i === 0 || b.x >= boxes[i - 1].x + boxes[i - 1].w - 1), 'left-to-right, no overlap');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });

  // Keyboard: Enter on the trigger opens the menu; ArrowRight moves along the row.
  await trigger.focus();
  await page.keyboard.press('Enter');
  await menu.waitFor();
  const focusedLabel = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open in sidebar');
  await page.keyboard.press('ArrowRight');
  assert.equal(await focusedLabel(), 'Small', 'ArrowRight moves to the next icon in the row');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  await noDetail('after keyboard navigation');

  // Resize via the menu (medium -> small), then unpin via the menu.
  await trigger.click();
  await menu.getByRole('menuitemradio', { name: 'Small', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.board-widget')[2].getAttribute('data-size') === 'small');
  await noDetail('after resizing');
  await widgets.nth(0).getByRole('button', { name: 'Widget options' }).click();
  await page.getByRole('menu').getByRole('menuitem', { name: 'Unpin from home', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.board-widget').length === 2);
  assert.deepEqual(errors, []);
  console.log('board-widgets ok');
} finally { await browser.close(); }
