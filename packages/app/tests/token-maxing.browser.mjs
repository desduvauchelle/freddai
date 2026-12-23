// Exercises the Token Maxing panel in a real browser at phone, tablet and desktop widths. Needs `pnpm dev:app` (port 1420).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.TOKEN_MAXING_SHOTS || '/tmp/freddai-token-maxing';
mkdirSync(out, { recursive: true });
const url = (query = '') => `http://127.0.0.1:1420/@fs${fileURLToPath(new URL('./fixtures/token-maxing.html', import.meta.url))}${query}`;
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  for (const width of [320, 390, 768, 1024, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 1180 } });
    const fits = async what => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways overflow at ${width}px (${what})`);
    await page.goto(url());
    // Off by default, a dry run, 10 hours and 5%; the decision is still shown.
    const now = page.getByRole('status').first();
    await now.getByText('Token Maxing is off.').waitFor();
    assert.equal(await page.getByLabel('Enable Token Maxing').isChecked(), false);
    assert.equal(await page.getByLabel(/^Dry run/).isChecked(), true);
    assert.equal(await page.getByLabel('Hours before the reset').inputValue(), '10');
    assert.equal(await page.getByLabel('Reserve percent').inputValue(), '5');
    await now.getByText('RS Luc: 24% left, 19 points usable').waitFor();
    await page.getByText('Skipped. Resets in 2 days; Token Maxing starts 10h before the reset.').waitFor();
    await page.getByText('Skipped. Autonomy policy: this project is not among the projects that may start tasks on their own.').waitFor();
    assert.equal(await page.getByRole('button', { name: /Pause Token Maxing/ }).count(), 0);
    await fits('off');
    await page.screenshot({ path: `${out}/off-${width}.png`, fullPage: true });
    // Mark a to-do, move it to the top of its project, turn it on, save once.
    await page.getByLabel('Rename the scene folders').check();
    await page.getByRole('button', { name: 'Move Rename the scene folders up' }).click();
    await page.getByRole('button', { name: 'Move Rename the scene folders up' }).click();
    assert(await page.getByRole('button', { name: 'Move Rename the scene folders up' }).isDisabled());
    await page.getByLabel('Enable Token Maxing').check();
    await page.getByLabel('Hours before the reset').fill('6');
    await page.getByRole('button', { name: 'Save Token Maxing' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    const saved = await page.evaluate(() => window.tokenMaxingSaves.at(-1));
    assert.deepEqual(saved.marks, ['t4', 't1', 't2', 't3']);
    assert.deepEqual([saved.enabled, saved.dryRun, saved.paused, saved.hoursBeforeReset, saved.reservePercent], [true, true, false, 6, 5]);
    await now.getByText('Dry run: nothing is started.').waitFor();
    // Pause acts at once, and Resume brings it back.
    await page.getByRole('button', { name: 'Pause Token Maxing' }).click();
    await now.getByText('Paused.').waitFor();
    assert.equal((await page.evaluate(() => window.tokenMaxingSaves.at(-1))).paused, true);
    await fits('paused');
    await page.screenshot({ path: `${out}/paused-${width}.png`, fullPage: true });
    await page.getByRole('button', { name: 'Resume Token Maxing' }).click();
    await page.getByRole('button', { name: 'Pause Token Maxing' }).waitFor();
    // Touch targets on phones.
    if (width <= 390) {
      const box = await page.getByRole('button', { name: 'Move Rename the scene folders down' }).boundingBox();
      assert(box.width >= 44 && box.height >= 44, `reorder button is ${box.width}x${box.height} at ${width}px`);
    }
    await page.close();
    // A task in flight.
    const running = await browser.newPage({ viewport: { width, height: 1180 } });
    await running.goto(url('?state=running'));
    await running.getByText(/^Port the save system on RS Luc, for 12m\. Stops at the reset/).waitFor();
    await running.getByText('One task at a time: "Port the save system" is running.').waitFor();
    assert(await running.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `sideways overflow at ${width}px (running)`);
    await running.screenshot({ path: `${out}/running-${width}.png`, fullPage: true });
    await running.close();
    console.log(`Token Maxing ${width}px passed`);
  }
} finally { await browser.close(); }
