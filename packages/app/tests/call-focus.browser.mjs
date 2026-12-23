// Run against apps/native Vite so the React compiler transforms the actual desktop hooks.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fixture = fileURLToPath(new URL('./fixtures/master-chief.html', import.meta.url));
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 1550, height: 900 } });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route("**/favicon.ico", route => route.fulfill({ status: 204 }));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto((process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420') + '/@fs' + fixture);
  await page.locator('.dashboard-call-start').click();
  const chip = page.getByTestId('call-focus-chip');
  await chip.waitFor();
  const open = async title => {
    await page.locator('.studio-row-open, .home-recent-open').filter({ hasText: title }).first().click();
    await page.getByRole('dialog').getByText(title, { exact: true }).first().waitFor();
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  };
  const emit = (event, payload) => page.evaluate(([event, payload]) => window.focusTest.emit(event, payload), [event, payload]);
  const check = async (label, name) => {
    await chip.getByText(label, { exact: true }).waitFor();
    await page.waitForTimeout(350); // sheet transition
    assert.equal(await chip.textContent(), label);
    assert.ok(await chip.locator('.call-focus-label').evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.screenshot({ path: (process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp') + '/focus-' + name + '.png' });
  };
  await emit('voice-call://state', { state: 'listening' });
  await open('Fix the login redirect bug');
  await check('Fix the login redirect bug', 'login');
  await close();
  await open('Deploy relay');
  await check('Deploy relay', 'relay');
  await emit('voice-call://speech-start');
  await emit('voice-call://state', { state: 'speech' });
  await close();
  await open('Fix the login redirect bug');
  await page.waitForTimeout(350);
  assert.equal(await chip.textContent(), 'Deploy relay');
  await emit('voice-call://state', { state: 'transcribing' });
  await emit('voice-call://segment', { text: 'What happened in this thread?', turnComplete: 1 });
  await emit('voice-call://state', { state: 'listening' });
  await page.waitForFunction(() => window.focusTest.sends.length === 1);
  const [send] = await page.evaluate(() => window.focusTest.sends);
  assert.equal(send.session, 'mc-thread');
  assert.equal(send.options.focus.thread_id, 's3');
  assert.equal(send.options.focus.changed_to.thread_id, 's1');
  await close();
  await check('No thread in focus', 'home');
  assert.equal(await page.evaluate(() => window.__invokeLog.filter(x => x === 'call_focus_current').length), 1);
  await page.locator('.home-tile-open').filter({ hasText: 'Freddai app' }).first().click();
  await page.getByRole('dialog').getByText('Write release notes', { exact: true }).first().click();
  await check('Write release notes', 'project');
  assert.deepEqual(errors, []);
  console.log('Compiled desktop focus passed', send.options.focus);
} finally { await browser.close(); }
