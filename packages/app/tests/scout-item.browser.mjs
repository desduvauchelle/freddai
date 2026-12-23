// Visual check of the Scout item thread panel. Needs dev server on port 1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.SCOUT_ITEM_SCREENSHOTS || fileURLToPath(new URL('../../../output/scout-v6', import.meta.url));
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/scout-item.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
const cases = [{ item: 'email', mode: 'inflow' }, { item: 'event', mode: 'plain' }];
const sizes = [[1200, 900], [820, 760]];
try {
  for (const c of cases) for (const [w, h] of sizes) for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    page.on('pageerror', e => logs.push('pageerror: ' + e));
    page.on('console', m => { if (m.type() === 'error') logs.push(`${m.type()}: ${m.text()}`); });
    await page.goto(`${base}/@fs${fixture}?item=${c.item}&mode=${c.mode}&theme=${theme}&w=${w}&h=${h}`);
    await page.getByRole('dialog', { name: 'Item thread' }).waitFor();
    await page.waitForTimeout(500);
    await page.locator('#host').screenshot({ path: `${out}/item-${c.item}-${c.mode}-${w}-${theme}.png` });
    await page.close();
  }
} finally {
  console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
