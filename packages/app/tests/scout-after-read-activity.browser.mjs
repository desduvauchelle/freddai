import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const OUT = process.env.OUT_DIR || fileURLToPath(new URL('../../../docs/verification/scout-after-read', import.meta.url));
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
let failed = false;
try {
  const fixture = fileURLToPath(new URL('./fixtures/scout-after-read-activity.html', import.meta.url));
  const base = process.env.FREDDAI_PREVIEW_URL;
  if (!base) throw new Error('Set FREDDAI_PREVIEW_URL to your own vite server (never port 1420).');
  for (const [file, qs, wantText, wantError] of [['e-activity-waiting-until-read.png', '', 'Waiting until read', false], ['f-activity-read-check-error.png', '?error=1', 'Waiting until read', true]]) {
    const page = await browser.newPage({ viewport: { width: 900, height: 420 } }); const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${base}/@fs${fixture}${qs}`);
    const row = page.getByTestId('log-row-parked');
    await row.waitFor({ timeout: 8000 });
    const text = await row.innerText();
    if (!text.includes(wantText)) { failed = true; console.log('FAIL', file, 'missing', wantText, '\n', text); }
    if (text.includes('Waiting for your OK')) { failed = true; console.log('FAIL', file, 'still says Waiting for your OK'); }
    if (!text.includes('Waits until read')) { failed = true; console.log('FAIL', file, 'no "Waits until read" step'); }
    if (wantError !== text.includes('Could not check whether this was read')) { failed = true; console.log('FAIL', file, 'error text presence', !wantError); }
    await page.screenshot({ path: `${OUT}/${file}` });
    if (errors.length) { failed = true; console.log('pageerrors', file, errors); }
    await page.close();
  }
} finally { await browser.close(); }
console.log(failed ? 'FAILED' : 'OK', OUT);
process.exit(failed ? 1 : 0);
