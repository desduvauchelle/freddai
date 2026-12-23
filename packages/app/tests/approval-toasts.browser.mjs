// Visual check of approval toasts. Needs dev server on port 1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/approval-toasts';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/approval-toasts.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
try {
  for (const [w, h] of [[1440, 900], [1000, 700]]) for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    page.on('pageerror', e => logs.push('pageerror: ' + e));
    page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
    await page.goto(`${base}/@fs${fixture}?theme=${theme}`);
    await page.locator('[data-testid=approval-toast]').first().waitFor();
    if (await page.locator('[data-testid=approval-toast]').count() !== 2) throw new Error('expected 2 toasts');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/toasts-${w}-${theme}.png` });
    await page.getByRole('button', { name: 'More requests' }).click();
    await page.getByRole('button', { name: '+1 more need you' }).waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/toasts-more-${w}-${theme}.png` });
    await page.getByRole('button', { name: 'Open details' }).click();
    await page.getByRole('dialog').waitFor();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${out}/modal-${w}-${theme}.png` });
    await page.close();
  }
} finally {
  console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
