import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 2400 } });
  await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/workspace-project-actions.html', import.meta.url))}`);
  const state = () => page.getByTestId('memberships').textContent().then(JSON.parse);
  const region = name => page.getByRole('region', { name, exact: true });
  await region('Play').getByRole('article', { name: 'Project alpha' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to workspace', exact: true }).hover();
  await page.screenshot({ path: '/tmp/workspace-submenu-context.png' });
  await page.getByRole('menuitem', { name: 'Work', exact: true }).click();
  assert.deepEqual(await state(), [['alpha', 'beta'], ['gamma'], ['alpha'], []]);
  await region('Third').getByRole('article', { name: 'Project alpha' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Remove from workspace' }).click();
  assert.deepEqual(await state(), [['alpha', 'beta'], ['gamma'], [], []]);
  await page.getByRole('button', { name: 'Reset fixture' }).click();
  async function drag(from, project, to, target) {
    const handle = region(from).getByRole('button', { name: 'Reorder ' + project });
    await handle.scrollIntoViewIfNeeded();
    const start = await handle.boundingBox();
    const finish = await region(to).getByRole('article', { name: 'Project ' + target }).boundingBox();
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(start.x + 15, start.y + 15, { steps: 5 });
    await page.mouse.move(finish.x + finish.width / 2, finish.y + finish.height / 2, { steps: 20 });
    await page.waitForTimeout(250);
    await page.mouse.up();
    await page.waitForTimeout(350);
  }
  await drag('Play', 'alpha', 'Work', 'beta');
  assert.deepEqual(await state(), [['alpha', 'beta'], ['gamma'], ['alpha'], []], 'Dragging shared card from second workspace merges into first and preserves third');
  assert.equal(await region('Work').getByRole('article', { name: 'Project alpha' }).count(), 1);
  await page.getByRole('button', { name: 'Reset fixture' }).click();
  await drag('Work', 'beta', 'Play', 'gamma');
  const moved = await state();
  assert.deepEqual(moved[0], ['alpha']);
  assert.equal(moved[1].filter(id => id === 'beta').length, 1, JSON.stringify(moved));
  assert.deepEqual(moved[2], ['alpha']);
  console.log('PASS: source-scoped removal, duplicate menu move, shared-card drag merge, new destination drag.');
} finally { await browser.close(); }
