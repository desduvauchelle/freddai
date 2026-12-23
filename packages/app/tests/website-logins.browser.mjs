// Visual check of Settings > Website logins. Needs dev server on port 1420 (`pnpm dev:app`). Output: output/vault-ui (or FREDDAI_LAYOUT_SCREENSHOTS).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || fileURLToPath(new URL('../../../output/vault-ui', import.meta.url));
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/website-logins.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
const open = async (query, viewport = { width: 1440, height: 900 }) => {
  const page = await browser.newPage({ viewport });
  page.on('pageerror', e => logs.push('pageerror: ' + e));
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
  await page.goto(`${base}/@fs${fixture}?${query}`);
  await page.getByRole('heading', { name: 'Saved logins' }).waitFor();
  return page;
};
const overflow = async (page, label) => { if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error(`horizontal overflow: ${label}`); };
try {
  let page = await open('empty=1'); await page.getByText('No saved logins yet').waitFor();
  await page.screenshot({ path: `${out}/1-empty.png` }); await page.close();

  for (const theme of ['light', 'dark']) for (const width of [1440, 820]) {
    page = await open(`theme=${theme}`, { width, height: 900 });
    await page.getByText('Session used').first().waitFor();
    await overflow(page, `list ${width} ${theme}`);
    await page.screenshot({ path: `${out}/2-list-${width}-${theme}.png`, fullPage: true }); await page.close();
  }

  page = await open('theme=light');
  await page.getByRole('button', { name: /Add login/ }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Site URL').fill('HTTPS://Shop.Example.com/login');
  await dlg.getByText('Also save username and password').click();
  await dlg.getByLabel('Username', { exact: true }).fill('denis'); await dlg.getByLabel('Password', { exact: true }).fill('hunter2');
  await dlg.getByText('Advanced: field selectors').click();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${out}/3-add-step1.png` });
  await dlg.getByRole('button', { name: 'Open sign-in window' }).click();
  await dlg.getByText(/two-factor/).waitFor();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${out}/4-add-step2.png` });
  await dlg.getByRole('button', { name: 'Done' }).click();
  await page.getByText('shop.example.com').first().waitFor();
  await page.screenshot({ path: `${out}/5-after-done.png` });
  await page.close();
} finally { console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n')); await browser.close(); }
