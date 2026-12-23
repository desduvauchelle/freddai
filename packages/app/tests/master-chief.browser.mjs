// Screenshots the top bar + Master Chief page. Needs the Vite dev server on :1420.
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const fixture = `/@fs${fileURLToPath(new URL('./fixtures/master-chief.html', import.meta.url))}`;
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-showandtell-verify';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const errors = [];
try {
  for (const appearance of ['light', 'dark']) {
    const ctx = await browser.newContext({ viewport: { width: 1609, height: 1273 }, colorScheme: appearance });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') errors.push(`${appearance}: ${m.text()}`); });
    page.on('pageerror', e => errors.push(`${appearance} pageerror: ${e.message}`));
    await page.addInitScript(a => { localStorage.setItem('freddai.appearance', a); }, appearance);
    await page.goto(`${base}${fixture}?appearance=${appearance}`);
    await page.waitForSelector('.app-titlebar', { timeout: 15000 });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${out}/a-dashboard-${appearance}.png` });
    const bar = await page.locator('.app-titlebar').boundingBox();
    await page.screenshot({ path: `${out}/a-topbar-right-${appearance}.png`, clip: { x: 1609 - 640, y: bar.y, width: 640, height: bar.height + 40 } });
    if (appearance === 'light') {
      const cluster = page.locator('.titlebar-cluster button');
      const n = await cluster.count();
      console.log('cluster buttons', n);
      for (let i = 0; i < n; i++) {
        await page.mouse.move(600, 600, { steps: 10 });
        await page.waitForTimeout(500);
        const bb = await cluster.nth(i).boundingBox();
        await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2, { steps: 10 });
        await page.waitForTimeout(1200);
        await page.screenshot({ path: `${out}/b-tooltip-${i + 1}.png`, clip: { x: 1609 - 640, y: bar.y, width: 640, height: bar.height + 90 } });
      }
      await page.mouse.move(600, 600);
    }
    await page.getByRole('button', { name: /Open Master Chief/ }).first().click().catch(async () => { await page.getByText('Master Chief').first().click(); });
    await page.waitForTimeout(4000);
    await page.screenshot({ path: `${out}/c-master-chief-${appearance}.png` });
    const opener = page.getByRole('button', { name: /^Settings$/ }).first();
    await opener.click();
    await page.waitForTimeout(150);
    if (appearance === 'light') await page.screenshot({ path: `${out}/d-sheet-midanim-${appearance}.png` });
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${out}/d-sheet-settings-${appearance}.png` });
    if (await page.getByRole('tab', { name: /Needs you/ }).count()) throw new Error('the Needs you tab must not exist');
    await page.getByRole('tab', { name: 'Board' }).click();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/d-sheet-board-${appearance}.png` });
    await ctx.close();
    const nctx = await browser.newContext({ viewport: { width: 900, height: 800 }, colorScheme: appearance });
    const np = await nctx.newPage();
    await np.addInitScript(a => { localStorage.setItem('freddai.appearance', a); }, appearance);
    await np.goto(`${base}${fixture}?appearance=${appearance}`);
    await np.waitForSelector('.app-titlebar', { timeout: 15000 });
    await np.waitForTimeout(1200);
    await np.getByRole('button', { name: /Open Master Chief/ }).first().click().catch(async () => { await np.getByText('Master Chief').first().click(); });
    await np.waitForTimeout(2500);
    await np.screenshot({ path: `${out}/e-narrow-closed-${appearance}.png` });
    await np.getByRole('button', { name: /^Settings$/ }).first().click();
    await np.waitForTimeout(1000);
    await np.screenshot({ path: `${out}/e-narrow-open-${appearance}.png` });
    await nctx.close();
  }
} finally { await browser.close(); }
console.log('console errors:', errors.length ? '\n' + errors.join('\n') : 'none');
