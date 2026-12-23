import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const OUT = process.env.OUT_DIR || fileURLToPath(new URL('../../../docs/verification/scout-after-read', import.meta.url));
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
let failed = false;
try {
  const fixture = fileURLToPath(new URL('./fixtures/scout-after-read.html', import.meta.url));
  const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
  for (const [name, w, dark] of [['light-wide', 1100, false], ['dark-wide', 1100, true], ['narrow-390', 390, false]]) {
    const page = await browser.newPage({ viewport: { width: w, height: 1100 } }); const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${base}/@fs${fixture}${dark ? '?dark=1' : ''}`);
    const toggle = page.getByRole('switch', { name: 'Only after marked as read' });
    await toggle.waitFor({ timeout: 8000 });
    const check = async (want) => { const v = await toggle.getAttribute('aria-checked'); if (v !== String(want)) { failed = true; console.log('FAIL', name, 'aria-checked', v, 'wanted', want); } };
    await check(false);
    if (name === 'light-wide') await page.screenshot({ path: `${OUT}/a-toggle-off.png` });
    await page.getByText('Only after marked as read', { exact: true }).click(); // clicking the label text toggles it
    await check(true);
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 0) { failed = true; console.log('FAIL', name, 'horizontal overflow px', overflow); }
    const file = { 'light-wide': 'b-toggle-on.png', 'dark-wide': 'c-dark-toggle-on.png', 'narrow-390': 'd-narrow-390-toggle-on.png' }[name];
    await page.screenshot({ path: `${OUT}/${file}`, fullPage: true });
    if (errors.length) { failed = true; console.log('pageerrors', name, errors); }
    await page.close();
  }
} finally { await browser.close(); }
console.log(failed ? 'FAILED' : 'OK', OUT);
process.exit(failed ? 1 : 0);
