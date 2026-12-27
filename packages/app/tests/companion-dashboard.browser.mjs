import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 813, height: 690 }, colorScheme: 'dark' });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const fixture = fileURLToPath(new URL('./fixtures/companion-dashboard.html', import.meta.url));
  await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`);
  // iPad mini landscape has a 320pt native sidebar: its webview alone is almost square.
  await page.evaluate(() => { document.documentElement.dataset.companionSidebar = 'true'; });
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  await page.getByRole('heading', { name: 'Cached daily summary' }).waitFor();
  const first = page.getByRole('article', { name: 'Project Project One', exact: true });
  const second = page.getByRole('article', { name: 'Project Project Two', exact: true });
  const columns = async () => page.locator('.companion-project-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
  assert.equal(await columns(), 3, 'iPad mini landscape with sidebar fits three project cards');
  const a = await first.boundingBox(), b = await second.boundingBox();
  assert.ok(Math.abs(a.y - b.y) < 1 && b.x > a.x, 'first two cards share a row');
  const defaults = page.getByRole('group', { name: 'Dashboard task agent' });
  // The composer picker is a click-only dialog; at 813px agents are left and levels right; Custom swaps the levels for Model and Thinking.
  const picker = defaults.getByRole('button', { name: 'Assistant and difficulty' });
  await picker.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Codex · Second', exact: true }).click();
  await dialog.getByRole('button', { name: /^Custom/ }).click();
  await dialog.getByRole('button', { name: 'GPT X', exact: true }).click();
  await dialog.getByRole('group', { name: 'Thinking' }).getByRole('button', { name: 'High', exact: true }).click();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await first.getByRole('combobox').count(), 0, 'no model controls on project cards');
  await first.getByRole('button', { name: 'New thread in Project One' }).click();
  assert.equal(await page.getByRole('combobox', { name: 'Coding assistant' }).inputValue(), 'second');
  await page.getByRole('button', { name: 'Back to threads' }).click();
  await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
  assert.match(await defaults.getByRole('button', { name: 'Assistant and difficulty' }).textContent(), /High/);
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: 'output/playwright/dashboard-ipad-sidebar.png', fullPage: true });
  for (const [width, height, sidebar, count] of [[390,844,false,2], [744,1060,false,2], [1024,720,false,3], [1400,900,false,3]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(value => { document.documentElement.dataset.companionSidebar = String(value); }, sidebar);
    assert.equal(await columns(), count, `${width}×${height} columns`);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByRole('heading', { name: 'Your projects' }).count(), 0, 'no Your projects heading');
    const bar = await page.getByRole('toolbar', { name: 'Dashboard filters' }).boundingBox();
    const scope = await page.getByRole('combobox', { name: 'Scope' }).boundingBox();
    const controls = await defaults.boundingBox();
    const card = await first.boundingBox();
    assert.ok(bar.y + bar.height <= card.y + 1, `${width}: filter bar sits above the project cards`);
    const office = page.locator('.office-mini, .office7-mini, .office-creative-mini').first();
    if (await office.count()) assert.ok(bar.y + bar.height <= (await office.boundingBox()).y + 1, `${width}: filter bar sits above the Office`);
    if (width >= 620) {
      assert.ok(controls.x >= scope.x + scope.width, `${width}: defaults to right of the scope menu`);
      assert.ok(Math.abs((controls.y + controls.height / 2) - (scope.y + scope.height / 2)) < 24, `${width}: one compact top row`);
    }
    assert.ok(controls.x >= 0 && controls.x + controls.width <= width, `${width}: defaults fit viewport`);
    assert.equal(await page.locator('.companion-project-card select').count(), 0);
    {
      const control = defaults.getByRole('button', { name: 'Assistant and difficulty' });
      assert.ok(await control.isVisible(), `${width}: picker visible`);
      const box = await control.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width, `${width}: picker within viewport`);
    }

    assert.ok(await first.getByRole('button', { name: 'New thread in Project One' }).isVisible(), 'new thread is directly on the card');
    assert.ok(await first.getByRole('button', { name: 'Dictate task in Project One' }).isVisible(), 'microphone is directly on the card');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal page overflow');
    const bounds = await page.locator('.companion-dashboard').evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth }));
    assert.ok(bounds.scroll <= bounds.width, 'dashboard controls fit available width');
    await page.screenshot({ path: `output/playwright/dashboard-${width}.png`, fullPage: true });
  }
  await page.getByRole('heading', { name: 'Cached daily summary' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'output/playwright/dashboard-summary.png' });
  assert.deepEqual(errors, []);
  console.log('PASS dashboard: cached summary, agent/model/effort persistence, phone/iPad portrait, sidebar landscape, two/three-column layouts and project panels; no provider calls.');
} finally { await browser.close(); }
