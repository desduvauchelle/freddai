// Visual check of Office v2. Needs dev server: `pnpm --filter @freddai/native dev` (port 1420).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/office2-shots';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/office2.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => logs.push('pageerror: ' + e));
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
  await page.goto(`${base}/@fs${fixture}?variant=mini`);
  await page.locator('canvas.office2-canvas').first().waitFor();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${out}/1-mini-3s.png` });
  const c = page.locator('canvas.office2-canvas').first(), b = await c.boundingBox();
  await page.mouse.click(b.x + 4, b.y + 4);
  await page.locator('[role=dialog]').waitFor();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: `${out}/2-overlay-3s.png` });
  await page.waitForTimeout(12000);
  await page.screenshot({ path: `${out}/3-overlay-15s.png` });
  await page.getByRole('button', { name: 'Events' }).click();
  await page.getByRole('menuitem', { name: 'Dragon fly-by' }).click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${out}/4-dragon.png` });
  await page.waitForTimeout(8000);
  for (let i = 0; i < 3; i++) {
    const btn = page.locator('[aria-label^="Daylight"]');
    if (/night/i.test(await btn.getAttribute('aria-label').then(s => s.split('Switch')[0]))) break;
    await btn.click();
  }
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/5-night.png` });
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `${out}/6-zoom.png` });
} finally {
  console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
