import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engine = process.env.OFFICE_WEBKIT ? webkit : chromium;
const browser = await engine.launch({ headless: true, ...(process.env.OFFICE_WEBKIT ? {} : { channel: process.env.PLAYWRIGHT_CHANNEL || undefined }) });
try {
  const page = await browser.newPage();
  const fixture = fileURLToPath(new URL('./fixtures/companion-dashboard.html', import.meta.url));
  for (const [width, height] of [[744, 1060], [390, 844], [320, 568], [1024, 720], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`);
    await page.getByRole('button', { name: 'Dashboard', exact: true }).click();
    await page.locator('.companion-header').waitFor({ state: 'visible' });
    const dialog = page.getByRole('dialog', { name: 'Office', exact: true });
    const openFull = async () => {
      await page.getByRole('button', { name: 'Workspace options', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Fullscreen', exact: true }).click();
      await dialog.waitFor({ state: 'visible' });
    };
    // A clipped/translated dashboard must not become the fullscreen containing block.
    await page.locator('.companion-dashboard').evaluate(el => { el.style.transform = 'translateZ(0)'; el.style.height = '1400px'; el.style.overflow = 'hidden'; });
    await openFull();
    assert.equal(await page.locator('.companion-header').count(), 0, 'fullscreen removes companion navigation');
    const exit = dialog.getByRole('button', { name: 'Exit full screen', exact: true });
    // The non-native companion's idle call launcher is fixed top-right at a higher z-index: it must not paint over the exit button while full screen.
    assert.equal(await page.locator('.dashboard-call-start').count(), 0, 'call launcher is hidden while the office is full screen');
    assert.equal(await exit.count(), 1, 'exactly one exit button');
    assert.equal(await exit.innerText(), 'Exit full screen', 'exit button shows visible text');
    const b = await exit.boundingBox();
    console.log(width, height, b);
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= width && b.y + b.height <= height, 'exit button fits viewport');
    assert.ok(b.width >= 44 && b.height >= 44, 'exit target supports touch');
    assert.ok(await exit.evaluate(el => { const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return top === el || el.contains(top); }), 'exit button is the top element at its centre');
    await page.setViewportSize({ width: height, height: width });
    const rotated = await exit.boundingBox();
    assert.ok(rotated.x >= 0 && rotated.y >= 0 && rotated.x + rotated.width <= height && rotated.y + rotated.height <= width, 'exit stays visible after rotation');
    await page.setViewportSize({ width, height });
    await exit.click({ timeout: 1500 });
    await dialog.waitFor({ state: 'detached' });
    await page.locator('.dashboard-call-start').waitFor({ state: 'visible' });
    await page.locator('.companion-header').waitFor({ state: 'visible' });
    // Escape must exit even when focus is on <body> after clicking the scene background.
    await openFull();
    await page.evaluate(() => { document.activeElement?.blur?.(); });
    const bg = await page.evaluate(() => {
      const dlg = document.querySelector('[role=dialog][aria-label=Office]');
      for (const fy of [.5, .4, .6, .3, .7, .2, .8]) for (const fx of [.5, .4, .6, .3, .7, .2, .8]) {
        const x = innerWidth * fx, y = innerHeight * fy, e = document.elementFromPoint(x, y);
        if (e && dlg.contains(e) && !e.closest('button,a,input,select,[role=button],[tabindex]:not([tabindex="-1"])')) return [x, y];
      }
      return null;
    });
    if (bg) await page.mouse.click(bg[0], bg[1]);
    assert.equal(await page.evaluate(() => document.activeElement === document.body || document.activeElement === null), true, 'focus is on body after background click');
    assert.equal(await dialog.count(), 1, 'background click keeps the overlay open');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await page.locator('.companion-header').waitFor({ state: 'visible' });
  }
  console.log('PASS fullscreen: visible, touch-sized, clickable exit button and Escape after a background click across phone/tablet/desktop sizes');
} finally { await browser.close(); }
