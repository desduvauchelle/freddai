// Visual check: pending approval asked inline at the end of the transcript -> approve -> question gone, compact confirmation in history -> reload. Also the 44-proposal fixture (?many: exactly one inline question, no tray/tab/count) and ?none (no question). Needs the dev server on 1420.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-approval-fix';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const url = `${base}/@fs${fileURLToPath(new URL('./fixtures/commander-decisions.html', import.meta.url))}`;
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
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
  await shot(page, { path: `${out}/1-pending-inline.png` });
  // Loud failure first: the card must stay and show the error.
  await page.goto(url + '?fail'); await card.waitFor();
  await page.getByRole('button', { name: /Yes/ }).first().click();
  await page.getByRole('alert').first().waitFor();
  assert.ok(await card.count(), 'question stays after a failed answer');
  await shot(page, { path: `${out}/1b-failed-answer-loud.png` });
  await page.goto(url); await card.waitFor();
  await page.getByRole('button', { name: /Yes/ }).first().click();
  const note = page.getByLabel(`Approved: save the schedule "Weekly release check"`);
  await note.waitFor();
  assert.equal(await card.count(), 0, 'question removed after approval');
  await page.evaluate(() => window.__send('Thanks, another message'));
  await note.waitFor();
  assert.equal(await card.count(), 0);
  await shot(page, { path: `${out}/2-approved-after-new-message.png` });
  await page.reload(); await note.waitFor();
  assert.equal(await card.count(), 0, 'still no question after reload');
  await shot(page, { path: `${out}/3-after-reload.png` });
  const order = await page.locator('.thread-transcript > *').evaluateAll(els => els.map(e => e.getAttribute('aria-label') || e.textContent));
  console.log(JSON.stringify(order));
  // 44 pending proposals: exactly one inline question, after the last message; no tray, Needs-you tab, count or badge.
  const many = (qs) => page.goto(url + qs).then(async () => { await page.evaluate(() => { localStorage.removeItem('fixture.proposals'); }); await page.goto(url + qs); await page.getByText('I\'ll check whether the schedule').waitFor(); await page.waitForTimeout(400); });
  await many('?many');
  assert.equal(await page.getByRole('article', { name: /Proposal:/ }).count(), 1, 'one inline question for 44 pending');
  assert.equal(await page.getByRole('group', { name: 'Needs your answer' }).count(), 1);
  assert.equal(await page.locator('.commander-approvals, .commander-tools-badge').count(), 0, 'no tray or badge');
  assert.equal(await page.getByRole('tab', { name: /Needs you/ }).count(), 0, 'no Needs-you tab');
  assert.equal(await page.getByText(/waiting on you/i).count(), 0, 'no waiting-on-you text');
  await shot(page, { path: `${out}/4-many-one-question.png` });
  await many('?none');
  assert.equal(await page.getByRole('article', { name: /Proposal:/ }).count(), 0, 'no question when none is fresh for this conversation');
  await shot(page, { path: `${out}/5-none-no-question.png` });
  console.log(logs.length ? `console issues:\n${logs.join('\n')}` : 'no console errors/warnings');
} finally { await browser.close(); }
