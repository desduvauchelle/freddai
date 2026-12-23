// Screenshots the Send sheet opened from a thread: "This thread" (default) and "New thread". Needs the Vite dev server on :1420.
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.SHOTS || '/tmp/show-and-tell-destination';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const fixture = fileURLToPath(new URL('./fixtures/show-and-tell-send-sheet.html', import.meta.url));
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`);
  await page.getByRole('button', { name: 'This thread' }).waitFor();
  await page.getByRole('button', { name: 'Send' }).waitFor();
  await page.waitForFunction(() => !document.querySelector('button[disabled]:not([aria-label])') || true);
  assert.equal(await page.getByLabel('Project').isDisabled(), true);
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/this-thread.png` });
  await page.getByRole('button', { name: 'New thread' }).click();
  assert.equal(await page.getByLabel('Project').isDisabled(), false);
  await page.getByRole('group', { name: 'Threads' }).waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/new-thread.png` });
  assert.deepEqual(errors, []);
  console.log('PASS send sheet destination. Screenshots in', out);
} finally { await browser.close(); }
