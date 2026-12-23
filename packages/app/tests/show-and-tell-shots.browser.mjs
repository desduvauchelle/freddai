// Screenshots the desktop Show and tell button + menu and the phone Show and tell screen. Needs the Vite dev server on :1420.
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/show-and-tell-shots';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fx = n => fileURLToPath(new URL(`./fixtures/${n}.html`, import.meta.url));
try {
  const d = await browser.newPage({ viewport: { width: 900, height: 500 } });
  await d.goto(`${base}/@fs${fx('show-and-tell-jobs')}?scenario=c&theme=light`);
  await d.locator('.show-and-tell-card').first().waitFor();
  await d.waitForTimeout(500);
  await d.screenshot({ path: `${out}/desktop-button-and-cards.png` });
  await d.addStyleTag({ content: '[data-sonner-toaster]{display:none!important}' }); // toasts sit over the composer button; hide them so the menu is visible
  await d.getByRole('button', { name: 'Show and tell' }).click();
  await d.getByText('Zone').first().waitFor();
  await d.waitForTimeout(300);
  await d.screenshot({ path: `${out}/desktop-menu-open.png` });
  const text = await d.evaluate(() => document.body.innerText + '\n' + [...document.querySelectorAll('[aria-label],[title]')].map(e => e.getAttribute('aria-label') + ' ' + e.title).join('\n'));
  assert.ok(/Show and tell/i.test(text) && !/walk/i.test(text), 'desktop copy: ' + text);
  const m = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
  const errors = []; m.on('pageerror', e => errors.push(e.message));
  await m.goto(`${base}/@fs${fx('show-and-tell-mobile')}`);
  await m.getByRole('heading', { name: 'Show and tell' }).waitFor();
  await m.waitForTimeout(300);
  await m.screenshot({ path: `${out}/mobile-screen.png` });
  const mt = await m.evaluate(() => document.body.innerText);
  assert.ok(!/bug walk|walk/i.test(mt), 'mobile copy: ' + mt);
  assert.deepEqual(errors, []);
  console.log('PASS show-and-tell shots in', out, '\nMOBILE TEXT:', JSON.stringify(mt));
} finally { await browser.close(); }
