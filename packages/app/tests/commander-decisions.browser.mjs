// Visual check: pending approval pinned -> approve -> pinned card gone, compact confirmation in history -> reload. Needs the dev server on 1420.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-approval-fix';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const url = `${base}/@fs${fileURLToPath(new URL('./fixtures/commander-decisions.html', import.meta.url))}`;
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' });
const logs = [];
const shot = async (page, opts) => { await page.evaluate(() => document.querySelectorAll('*').forEach(e => { if (e.scrollTop) e.scrollTop = 0; })); await page.screenshot(opts); };
try {
  const page = await browser.newPage({ viewport: { width: 940, height: 940 } });
  page.on('pageerror', e => logs.push('pageerror: ' + e));
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
  await page.goto(url);
  await page.evaluate(() => { localStorage.removeItem('fixture.proposals'); localStorage.removeItem('fixture.messages'); });
  await page.reload();
  const card = page.getByRole('article', { name: /Proposal:/ });
  await card.waitFor();
  await shot(page, { path: `${out}/1-pending-pinned.png` });
  // Loud failure first: the card must stay and show the error.
  await page.goto(url + '?fail'); await card.waitFor();
  await page.getByRole('button', { name: /Yes/ }).first().click();
  await page.getByRole('alert').first().waitFor();
  assert.ok(await card.count(), 'card stays pinned after a failed answer');
  await shot(page, { path: `${out}/1b-failed-answer-loud.png` });
  await page.goto(url); await card.waitFor();
  await page.getByRole('button', { name: /Yes/ }).first().click();
  const note = page.getByLabel(`Approved: save the schedule "Daily workflow suggestions"`);
  await note.waitFor();
  assert.equal(await card.count(), 0, 'pinned card removed after approval');
  await page.evaluate(() => window.__send('Thanks, another message'));
  await note.waitFor();
  assert.equal(await card.count(), 0);
  await shot(page, { path: `${out}/2-approved-after-new-message.png` });
  await page.reload(); await note.waitFor();
  assert.equal(await card.count(), 0, 'still not pinned after reload');
  await shot(page, { path: `${out}/3-after-reload.png` });
  const order = await page.locator('.thread-transcript > *').evaluateAll(els => els.map(e => e.getAttribute('aria-label') || e.textContent));
  console.log(JSON.stringify(order));
  console.log(logs.length ? `console issues:\n${logs.join('\n')}` : 'no console errors/warnings');
} finally { await browser.close(); }
