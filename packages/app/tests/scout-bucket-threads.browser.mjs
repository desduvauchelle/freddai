// Screenshots for hiding Scout-bucket poll threads (synthetic fixtures only). Needs the dev server on port 1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.SCOUT_BUCKET_SCREENSHOTS || fileURLToPath(new URL('../../../output/scout-bucket-threads', import.meta.url));
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/scout-bucket-threads.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
const open = async (qs, size) => {
  const page = await browser.newPage({ viewport: size });
  page.on('pageerror', e => logs.push('pageerror: ' + e));
  page.on('console', m => { if (m.type() === 'error') logs.push(m.text()); });
  await page.goto(`${base}/@fs${fixture}?${qs}`);
  await page.locator('#host').waitFor();
  await page.waitForTimeout(600);
  return page;
};
const failures = [];
try {
  for (const f of ['off', 'on']) {
    const page = await open(`view=dashboard&filter=${f}`, { width: 460, height: 900 });
    const rows = await page.locator('[data-thread]').count();
    console.log(`dashboard filter=${f}: ${rows} rows`);
    if (f === 'off' && rows < 60) failures.push(`dashboard off shows ${rows}`);
    if (f === 'on' && rows !== 8) failures.push(`dashboard on shows ${rows}`);
    await page.locator('#host').screenshot({ path: `${out}/dashboard-${f === 'off' ? 'before' : 'after'}.png` });
    await page.close();
  }
  {
    const page = await open('view=item', { width: 1200, height: 900 });
    const n = await page.getByTestId('open-automation-thread').count();
    console.log(`item: ${n} Open thread controls`);
    if (n < 2) failures.push(`item has ${n} controls`);
    await page.getByTestId('open-automation-thread').first().click();
    const title = await page.title();
    if (title !== 'open:thr-automation-1') failures.push(`item click opened ${title}`);
    await page.locator('#host').screenshot({ path: `${out}/scout-item-open-thread.png` });
    await page.close();
  }
  {
    const page = await open('view=conversations', { width: 1000, height: 700 });
    console.log('conversations toggle:', await page.getByTestId('quiet-checks-toggle').textContent());
    await page.locator('#host').screenshot({ path: `${out}/scout-automation-threads.png` });
    await page.getByTestId('quiet-checks-toggle').click();
    await page.locator('[data-testid^="conversation-quiet-"]').first().waitFor();
    console.log('expanded quiet rows:', await page.locator('[data-testid^="conversation-quiet-"]').count());
    await page.close();
  }
} finally {
  console.log('CONSOLE ERRORS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
if (failures.length) { console.error('FAILURES:\n' + failures.join('\n')); process.exit(1); }
