// Visual check of Scout inflow check + all clear at 820/1200 px, light + dark. Needs dev server on port 1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || fileURLToPath(new URL('../../../output/scout-v6', import.meta.url));
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/scout-inflow.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
try {
  for (const [view, prefix, ready] of [['inflow', 'inflow', 'Finish inflow'], ['allclear', 'all-clear', 'Go to overview']]) {
    for (const width of [820, 1200]) for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      page.on('pageerror', e => logs.push('pageerror: ' + e));
      page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
      await page.goto(`${base}/@fs${fixture}?view=${view}&theme=${theme}`);
      await page.getByText(ready).first().waitFor();
      if (view === 'inflow') {
        await page.getByRole('button', { name: /Client requests/ }).first().click();
        await page.getByRole('button', { name: /How do I upload a file/ }).click();
      }
      await page.waitForTimeout(400);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (overflow > 0) logs.push(`horizontal overflow ${overflow}px: ${view} ${width} ${theme}`);
      await page.screenshot({ path: `${out}/${prefix}-${width}-${theme}.png`, fullPage: true });
      await page.close();
    }
  }
} finally {
  console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
