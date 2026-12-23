import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
// Phone Scout section against the offline fixture Mac (tests/fixtures/mobile-scout.tsx). No pairing, accounts or provider.
// Needs `pnpm dev:app`. FREDDAI_PREVIEW_URL overrides http://127.0.0.1:1420; screenshots go to /tmp/scout-shots (FREDDAI_LAYOUT_SCREENSHOTS overrides).
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/scout-shots';
await mkdir(out, { recursive: true });
const fixture = fileURLToPath(new URL('./fixtures/mobile-scout.html', import.meta.url));
const base = `${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`;
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const problems = [];
const settle = page => page.waitForTimeout(450);
async function run(theme, steps) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, colorScheme: theme });
  const page = await context.newPage();
  page.on('console', m => m.type() === 'error' && !m.location().url.endsWith('favicon.ico') && problems.push(`console: ${m.text()} ${m.location().url}`));
  page.on('pageerror', e => problems.push(`pageerror: ${e.message}`));
  page.on('requestfailed', r => problems.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));
  page.on('response', r => r.status() >= 400 && !r.url().endsWith('favicon.ico') && problems.push(`http ${r.status()}: ${r.url()}`));
  await page.goto(`${base}?theme=${theme}`);
  await page.getByRole('button', { name: 'Scout', exact: true }).click();
  await page.getByRole('tab', { name: 'Inflow' }).waitFor();
  // The screen scrolls inside .companion-schedules-body, so a plain fullPage shot clips it: grow the viewport to the content height for the shot (not while a sheet is open, which is viewport-fixed).
  const shot = async name => {
    await settle(page);
    let grown = false;
    if (!await page.getByRole('dialog').count()) for (let i = 0; i < 4; i++) {
      const missing = await page.evaluate(() => { const el = document.querySelector('.companion-schedules-body'); return el ? el.scrollHeight - el.clientHeight : 0; });
      if (missing <= 1) break;
      grown = true; await page.setViewportSize({ width: 390, height: Math.min(page.viewportSize().height + missing, 4000) }); await settle(page);
    }
    await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
    if (grown) await page.setViewportSize({ width: 390, height: 844 });
  };
  const noOverflow = async label => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${label}: no horizontal overflow`);
  const tab = async name => { await page.getByRole('tab', { name }).click(); await settle(page); await noOverflow(name); };
  await steps({ page, shot, tab, noOverflow });
  await context.close();
}
await run('light', async ({ page, shot, tab }) => {
  await shot('01-inflow');
  const countBefore = await page.getByRole('button', { name: 'Approve', exact: true }).count();
  await page.getByRole('button', { name: 'Open Tom Baker: Can you resend the March invoice?' }).locator('xpath=ancestor::*[.//button[normalize-space()="Approve"]][1]').getByRole('button', { name: 'Approve', exact: true }).click();
  await page.waitForFunction(n => [...document.querySelectorAll('button')].filter(b => b.textContent.trim() === 'Approve').length === n - 1, countBefore, { timeout: 5000 });
  const tomRow = page.getByRole('button', { name: /^Open Tom Baker/ }).locator('xpath=ancestor::*[.//button[normalize-space()="Undo"]][1]');
  await tomRow.getByRole('button', { name: 'Undo' }).waitFor({ timeout: 5000 });
  await shot('02-inflow-after-approve');
  await page.getByRole('button', { name: /^Open Steven Hyde/ }).click();
  await page.getByRole('dialog').waitFor();
  await shot('03-inflow-item-sheet');
  await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });

  // A proposal that sends mail: the row says "Review & send" (never a one-tap approve), the sheet shows what goes out, then "Approve & send".
  const danaRow = () => page.getByRole('button', { name: /^Open Dana Okafor/ }).locator('xpath=ancestor::li[1]');
  assert.equal(await danaRow().getByRole('button', { name: /^Approve/ }).count(), 0, 'send proposal has no one-tap Approve');
  await danaRow().getByRole('button', { name: 'Review & send' }).click();
  const review = page.getByRole('dialog'); await review.waitFor();
  assert.match(await review.getByTestId('outgoing-to').innerText(), /dana@northfield\.example/);
  assert.match(await review.getByTestId('outgoing-subject').innerText(), /Re: Demo agenda for Thursday\?/);
  assert.match(await review.getByTestId('outgoing-body').innerText(), /Authoring walkthrough/);
  const sendButton = review.getByRole('button', { name: 'Approve & send' });
  await sendButton.scrollIntoViewIfNeeded();
  const box = await sendButton.boundingBox();
  assert.ok(box && box.y + box.height <= page.viewportSize().height - 8, 'Approve & send is inside the viewport, above the bottom edge');
  await shot('25-inflow-send-review');
  await sendButton.click();
  await review.getByText('Done', { exact: true }).waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: 'Review & send' }).count(), 0, 'the sent proposal left pending');
  await danaRow().getByText('Done', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await danaRow().getByRole('button', { name: 'Undo' }).count(), 0, 'a sent email has no Undo');

  await tab('Feed');
  await shot('04-feed');
  await page.getByRole('button', { name: /^Open email from The Neuron/ }).click();
  await page.getByRole('dialog').waitFor();
  await shot('05-feed-entry');
  await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });

  await tab('Overview');
  await shot('06-overview');
  await page.getByRole('button', { name: 'Open note Client requests' }).click();
  await page.getByRole('dialog').waitFor();
  await shot('07-overview-note');
  await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });

  await tab('Buckets');
  await shot('08-buckets');
  await page.getByRole('button', { name: 'Edit Bills' }).click();
  await page.getByRole('dialog').waitFor();
  await shot('09-bucket-editor');
  await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'New bucket' }).click();
  await page.getByRole('dialog').waitFor();
  await shot('10-new-bucket-sheet');
  await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const modes = page.getByRole('radiogroup', { name: 'Mode for Newsletters' });
  const before = await modes.getByRole('radio', { checked: true }).innerText();
  const target = before === 'Off' ? 'Baby monitor' : 'Off';
  await modes.getByRole('radio', { name: target, exact: true }).click();
  await modes.getByRole('radio', { name: target, exact: true, checked: true }).waitFor({ timeout: 5000 });
  await shot('11-buckets-mode-changed');

  await tab('Sources');
  await shot('12-sources');
  const sourceRow = () => page.getByRole('button', { name: /Old Co/ });
  const groupOf = async () => sourceRow().locator('xpath=ancestor::section[1]').getAttribute('aria-label');
  const groupBefore = await groupOf();
  await sourceRow().click();
  const dialog = page.getByRole('dialog'); await dialog.waitFor();
  await shot('13-source-sheet');
  const ws = dialog.getByLabel('Workspace'), pr = dialog.getByLabel('Project');
  const wsOptions = await ws.locator('option').evaluateAll(o => o.map(x => ({ v: x.value, t: x.textContent })));
  const current = await ws.inputValue();
  const next = wsOptions.find(o => o.v && o.v !== current);
  assert.ok(next, 'a different workspace exists');
  await ws.selectOption(next.v);
  const projects = await pr.locator('option').evaluateAll(o => o.map(x => x.value).filter(Boolean));
  assert.ok(projects.length, 'the new workspace offers a project');
  await pr.selectOption(projects[0]);
  await shot('14-source-sheet-reassigned');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 5000 });
  const groupAfter = await groupOf();
  assert.notEqual(groupAfter, groupBefore, `source moved group (${groupBefore} -> ${groupAfter})`);
  await shot('15-sources-after-move');

  await page.getByRole('button', { name: 'Back' }).first().click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog'); await settings.waitFor();
  await settings.locator('summary', { hasText: /^Scout/ }).click();
  await settings.getByRole('button', { name: 'Sources and workspaces' }).waitFor({ timeout: 5000 });
  await settings.getByRole('button', { name: 'Sources and workspaces' }).scrollIntoViewIfNeeded();
  await shot('16-settings-scout-group');
});
await run('dark', async ({ page, shot, tab }) => {
  for (const [i, name] of ['Inflow', 'Feed', 'Overview', 'Buckets', 'Sources'].entries()) { await tab(name); await shot(`${20 + i}-dark-${name.toLowerCase()}`); }
});
await browser.close();
assert.deepEqual(problems, [], 'no console errors or failed requests');
console.log('PASS mobile Scout: five tabs, approve, review and send a mail proposal, item/feed/note sheets, bucket editor + new bucket + mode change, source reassignment, settings group; light and dark, no console errors or failed requests.');
