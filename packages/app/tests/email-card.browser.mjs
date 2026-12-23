// Visual check of the Gmail email cards. Needs dev server on port 1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/email-card-shots';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/email-card.html', import.meta.url));
const shots = [
  ['read-desktop-light', 'read', 'light', 1100], ['thread-desktop-light', 'thread', 'light', 1100], ['read-desktop-dark', 'read', 'dark', 1100],
  ['draft-desktop-light', 'draft', 'light', 1100], ['draft-desktop-dark', 'draft', 'dark', 1100], ['draft-html-desktop-light', 'html', 'light', 1100],
  ['draft-error-desktop-light', 'error', 'light', 1100], ['draft-sent-desktop-light', 'sent', 'light', 1100], ['draft-missing-desktop-light', 'missing', 'light', 1100],
  ['read-phone-light', 'read', 'light', 390], ['thread-phone-dark', 'thread', 'dark', 390], ['draft-phone-light', 'draft', 'light', 390], ['draft-phone-dark', 'draft', 'dark', 390],
  ['draft-error-phone-light', 'error', 'light', 390], ['draft-sent-phone-light', 'sent', 'light', 390],
];
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
try {
  for (const [name, view, theme, width] of shots) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 2 });
    page.on('pageerror', e => logs.push(`${name} pageerror: ${e}`));
    page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${name} ${m.type()}: ${m.text()}`); });
    await page.goto(`${base}/@fs${fixture}?view=${view}&theme=${theme}${width < 600 ? '&density=compact' : ''}`);
    await page.locator('.gmail-card').first().waitFor();
    await page.waitForFunction(() => !document.querySelector('.gmail-card-spin'));
    if (view === 'error') await page.locator('.gmail-card-error').waitFor();
    if (view === 'sent') await page.locator('.gmail-card-sent').waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    if (overflow) logs.push(`${name}: horizontal overflow`);
    await page.close();
  }
} finally {
  console.log('LOGS:\n' + logs.slice(0, 30).join('\n'));
  await browser.close();
}
