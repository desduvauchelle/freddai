import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const out = process.env.SHOTS || '/tmp/vanity-stats';
try {
  for (const [w, h] of [[1280, 800], [1600, 1000]]) for (const theme of ['light', 'dark']) for (const empty of [false, true]) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
    await page.goto(`${base}/@fs${fileURLToPath(new URL('./fixtures/vanity-stats.html', import.meta.url))}?theme=${theme}${empty ? '&empty=1' : ''}`);
    const stats = page.getByLabel('Vanity stats'); await stats.waitFor();
    await stats.scrollIntoViewIfNeeded(); await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${w}-${theme}${empty ? '-empty' : ''}.png` });
    if (errors.length) console.log(w, theme, errors);
    await page.close();
  }
  console.log('done');
} finally { await browser.close(); }
