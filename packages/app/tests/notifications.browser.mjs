// Visual check of notification toasts + settings. Needs dev server on port 1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-notifications';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/notifications.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
try {
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', e => logs.push('pageerror: ' + e));
    page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
    await page.goto(`${base}/@fs${fixture}?view=toasts&theme=${theme}`);
    await page.locator('[data-testid=app-toast]').first().waitFor();
    if (await page.locator('[data-testid=app-toast]').count() !== 4) throw new Error('expected 4 toasts');
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${out}/toasts-${theme}.png` });
    if (theme === 'light') await page.screenshot({ path: `${out}/toasts-light-zoom.png`, clip: { x: 1020, y: 480, width: 420, height: 420 } });
    await page.goto(`${base}/@fs${fixture}?view=settings&theme=${theme}`);
    await page.getByText('8 seconds').first().waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/settings-${theme}.png` });
    await page.close();
  }
} finally {
  console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
