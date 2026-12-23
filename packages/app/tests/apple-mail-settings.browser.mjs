import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_SCREENSHOT || '/tmp/apple-mail-settings.png';
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`http://127.0.0.1:1420/@fs${fileURLToPath(new URL('./fixtures/apple-mail-settings.html', import.meta.url))}`);
  await page.getByText('Connected. 2 mail accounts available.').waitFor();
  if (await page.getByRole('switch').getAttribute('aria-checked') !== 'true') throw new Error('switch is not checked');
  await page.screenshot({ path: out });
  console.log(`saved ${out}`);
} finally { await browser.close(); }
