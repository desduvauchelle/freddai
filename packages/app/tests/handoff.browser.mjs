// Visual check of the agent handoff card. Needs the dev server on port 1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || 'output/handoff-ui';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/handoff.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
try {
  for (const view of ['desktop', 'mobile']) for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: view === 'mobile' ? { width: 390, height: 500 } : { width: 900, height: 420 }, colorScheme: theme });
    page.on('pageerror', e => logs.push('pageerror: ' + e));
    page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
    await page.goto(`${base}/@fs${fixture}?view=${view}&theme=${theme}`);
    await page.getByTestId('handoff-card').waitFor();
    if (view === 'mobile') {
      const box = await page.getByTestId('handoff-card').boundingBox();
      if (box.x < 0 || box.x + box.width > 390) throw new Error('card overflows 390px');
    }
    await page.screenshot({ path: `${out}/${view}-${theme}.png` });
    await page.close();
  }
} finally {
  console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
