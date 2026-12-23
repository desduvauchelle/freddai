import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = process.env.FREDDAI_BROWSER_ENGINE === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  for (const appearance of ['light', 'dark']) for (const width of [320, 430, 768, 1024, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width < 1100 });
    await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/project-context-menu.html', import.meta.url))}`);
    await page.evaluate(appearance => { document.documentElement.dataset.freddaiAppearance = appearance; document.documentElement.dataset.freddaiTheme = 'freddai'; }, appearance);
    const card = page.getByRole('article');
    await card.click({ button: 'right', position: { x: 35, y: 20 } });
    const menu = page.getByRole('menu');
    await menu.waitFor();
    const background = await menu.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.ok(background !== 'rgba(0, 0, 0, 0)' && background !== 'transparent', `${width}: menu must have an opaque background (${background})`);
    const item = page.getByRole('menuitem', { name: 'Hide project' });
    assert.ok(await item.evaluate(el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), `${width}: item must receive clicks above surrounding content`);
    if (width < 1100) assert.ok(await item.evaluate(el => el.getBoundingClientRect().height >= 44), 'Touch menu targets must be at least 44px');
    await item.click();
    assert.equal(await page.locator('output').textContent(), 'Project hidden');
    await card.click({ button: 'right', position: { x: 35, y: 20 } });
    await page.getByRole('menuitem', { name: 'Unhide project' }).click();
    assert.equal(await page.locator('output').textContent(), 'Project visible');
    await card.click({ button: 'right', position: { x: 35, y: 20 } });
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    await card.click({ button: 'right', position: { x: 35, y: 20 } });
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('output').textContent(), 'Project hidden');
    await card.click({ button: 'right', position: { x: width - 50, y: 20 } });
    assert.ok(await menu.evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; }), `${width}: menu stays in viewport`);
    await page.screenshot({ path: `/tmp/freddai-project-menu-${appearance}-${width}.png` });
    await page.close();
  }
  console.log('PASS: project menu background, hit testing, hide/unhide, keyboard, dismissal and viewport bounds at five screen widths.');
} finally { await browser.close(); }
