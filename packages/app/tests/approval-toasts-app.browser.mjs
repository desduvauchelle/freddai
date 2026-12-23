// Screenshot proof of desktop approval toasts in the real DesktopApp. Needs the Vite dev server (default :1420).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.APPROVAL_SHOTS || '/Users/denisduvauchelle/Documents/code/freddai/.tmp/approval-ui';
mkdirSync(out, { recursive: true });
const fixture = fileURLToPath(new URL('./fixtures/approval-toasts-app.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1270 } });
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`);
  // Toasts show on Home and other basic views, and are hidden while a thread sheet or page is open.
  const region = page.getByRole('region', { name: 'Requests needing you' });
  await region.waitFor({ timeout: 15000 });
  const toasts = page.getByTestId('approval-toast');
  await toasts.nth(1).waitFor();
  assert.equal(await toasts.count(), 2);
  const update = page.locator('[data-sonner-toast]').filter({ hasText: 'New Freddai build installed' });
  await update.waitFor({ timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(800);
  const box = async l => l.boundingBox();
  const stack = await box(region);
  const bar = await box(page.locator('footer.statusbar'));
  console.log('stack', stack, 'statusbar', bar);
  assert.ok(stack.x <= 40, `stack left ${stack.x} within 40px`);
  assert.ok(stack.y + stack.height <= bar.y, `stack bottom ${stack.y + stack.height} above statusbar top ${bar.y}`);
  const upd = await update.count() ? await box(update.first()) : null;
  if (upd) {
    for (let i = 0; i < 2; i++) { const t = await box(toasts.nth(i)); const hit = !(upd.x + upd.width <= t.x || t.x + t.width <= upd.x || upd.y + upd.height <= t.y || t.y + t.height <= upd.y); assert.ok(!hit, `update toast overlaps approval ${i}`); }
    console.log('update toast', upd, 'no overlap with approvals');
  } else console.log('WARN update toast not shown');
  await page.screenshot({ path: `${out}/A-bottom-left-full.png` });
  const first = toasts.first();
  await first.screenshot({ path: `${out}/C-context-collapsed.png` });
  const clip = { x: 0, y: Math.max(0, stack.y - 60), width: 560, height: stack.height + 120 };
  for (const [label, file] of [['Open thread', 'B-tooltip.png'], ['Allow once', 'B2-tooltip-allow.png']]) {
    await page.mouse.move(800, 300); await page.evaluate(() => document.activeElement?.blur()); await page.waitForTimeout(300);
    await first.getByRole('button', { name: label }).focus();
    await page.locator('[role=tooltip]').first().waitFor({ timeout: 3000 });
    await page.waitForTimeout(500);
    assert.equal(await page.locator('[role=tooltip]').filter({ hasText: label }).count() > 0, true);
    await page.screenshot({ path: `${out}/${file}`, clip });
  }
  await page.mouse.move(800, 300); await page.keyboard.press('Escape');
  await first.getByRole('button', { name: 'Details', exact: true }).click();
  await page.getByRole('dialog').waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/D-details-modal.png` });
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  // Open a thread: the toasts must disappear (the thread shows its own request inline).
  await page.getByLabel('Thread list').getByText('Write release notes').click();
  await page.getByTestId('thread-sheet').waitFor({ timeout: 10000 });
  await page.waitForTimeout(800);
  assert.equal(await page.getByTestId('approval-toast').count(), 0, 'no approval toast over an open thread');
  await page.screenshot({ path: `${out}/E-thread-open-no-toast.png` });
  await page.keyboard.press('Escape');
  await page.getByTestId('thread-sheet').waitFor({ state: 'detached' });
  await toasts.nth(1).waitFor({ timeout: 5000 }); // nothing lost: both requests are back on the dashboard
  // click checks (second toast, so first stays)
  await page.evaluate(() => { window.__invokes.length = 0; });
  const t2 = () => toasts.filter({ hasText: 'Fix pricing page copy' });
  await t2().getByRole('button', { name: 'Allow once' }).click();
  await page.waitForTimeout(500);
  await page.getByTestId('approval-toast').getByRole('button', { name: 'Decline' }).first().click();
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'Open thread' }).first().click().catch(() => {});
  await page.waitForTimeout(500);
  const calls = await page.evaluate(() => window.__invokes.filter(c => c.command === 'respond' || /thread|open/.test(c.command)));
  console.log('INVOKES', JSON.stringify(calls));
  console.log('ERRORS', JSON.stringify(errors));
} finally { await browser.close(); }
