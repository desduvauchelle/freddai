// Screenshots the full DesktopApp with per-project managers (stubbed invoke). Needs the Vite dev server on :1420.
// PLAYWRIGHT_MODULE=/Users/denisduvauchelle/Documents/code/app-factory/node_modules/playwright/index.mjs node packages/app/tests/project-manager-desktop.browser.mjs
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const fixture = `/@fs${fileURLToPath(new URL('./fixtures/project-manager-desktop.html', import.meta.url))}`;
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-chief';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const errors = [];
const fresh = async (width = 1440, height = 900) => {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: 'dark' });
  const page = await ctx.newPage();
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  await page.addInitScript(() => { localStorage.setItem('freddai.appearance', 'dark'); });
  await page.goto(`${base}${fixture}`);
  await page.waitForSelector('.app-titlebar', { timeout: 15000 });
  await page.waitForTimeout(1500);
  return { ctx, page };
};
const tab = async (page, name) => { await page.getByRole('tab', { name }).click(); await page.waitForTimeout(700); };
try {
  let { ctx, page } = await fresh();
  await page.screenshot({ path: `${out}/desktop-sidebar.png` });
  await page.getByRole('button', { name: 'Manager for Freddai app' }).click();
  await page.waitForSelector('[aria-label="Freddai app manager"]');
  await page.waitForTimeout(2500);
  // Chat first: at this width the panel would overlay, so it starts closed; the Tools button has no count (held actions are asked inline in the conversation).
  await page.screenshot({ path: `${out}/desktop-manager-open.png` });
  if (!(await page.getByRole('tab', { name: 'Board' }).count())) await page.getByRole('button', { name: /^Tools/ }).click();
  if (await page.getByRole('tab', { name: /Needs you/ }).count()) throw new Error('the Needs you tab must not exist');
  await tab(page, 'Board');
  await page.screenshot({ path: `${out}/desktop-manager-overlay.png` });
  await tab(page, 'Board'); await page.screenshot({ path: `${out}/desktop-manager-board.png` });
  await tab(page, 'Activity'); await page.screenshot({ path: `${out}/desktop-manager-activity.png` });
  await tab(page, 'Threads'); await page.screenshot({ path: `${out}/desktop-manager-threads.png` });
  await ctx.close();
  ({ ctx, page } = await fresh(1800, 1000));
  await page.getByRole('button', { name: 'Manager for Freddai app' }).click();
  await page.waitForSelector('[aria-label="Freddai app manager"]');
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${out}/desktop-manager-docked.png` });
  await ctx.close();
  ({ ctx, page } = await fresh());
  await page.getByTestId('thread-list').getByRole('button', { name: 'More actions for Freddai app' }).click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/desktop-menu.png` });
  await page.getByRole('menuitem', { name: 'Manager' }).click();
  await page.waitForSelector('[aria-label="Freddai app manager"]', { timeout: 5000 });
  console.log('dropdown Manager item opened the manager view');
  await ctx.close();
  ({ ctx, page } = await fresh());
  await page.getByRole('button', { name: 'Manager for Relay service' }).click();
  await page.waitForTimeout(2000);
  await page.screenshot({ path: `${out}/desktop-manager-firstrun.png` });
  await ctx.close();
  // Dashboard cards: Manager button first in each card's action group, attention dot on the waiting project.
  for (const [width, name] of [[1440, 'desktop-dashboard-cards'], [1100, 'desktop-dashboard-cards-1100']]) {
    ({ ctx, page } = await fresh(width, 900));
    await page.getByRole('button', { name: 'Dashboard' }).first().click();
    const home = page.getByRole('region', { name: 'Home', exact: true });
    await home.waitFor();
    await page.waitForTimeout(800);
    const cards = home.getByRole('article');
    const n = await cards.count();
    if (n < 3) throw new Error(`expected 3 project cards on the dashboard, saw ${n}`);
    for (let i = 0; i < n; i++) {
      const card = cards.nth(i);
      const title = card.locator('.home-tile-open strong');
      const box = await title.boundingBox(), clip = await title.evaluate(el => el.scrollWidth > el.clientWidth + 1);
      if (clip) throw new Error(`card title clipped at ${width}px: ${await title.textContent()}`);
      if ((await card.getByRole('button', { name: 'Manager' }).count()) !== 1) throw new Error('missing Manager button');
      if (!box) throw new Error('no title box');
    }
    const waiting = await home.locator('.home-tile-manager[data-needs]').count();
    if (waiting !== 1) throw new Error(`expected exactly one attention dot, saw ${waiting}`);
    if (await home.getByRole('article', { name: /Master Chief/ }).count()) throw new Error('commander card must not exist');
    await home.getByRole('heading', { name: /Projects/i }).first().evaluate(el => el.scrollIntoView({ block: 'start' })).catch(() => cards.first().evaluate(el => el.scrollIntoView({ block: 'start' })));
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${name}.png` });
    if (width === 1440) {
      await home.getByRole('article', { name: 'Project Freddai app' }).getByRole('button', { name: 'Manager' }).click();
      await page.waitForSelector('[aria-label="Freddai app manager"]', { timeout: 5000 });
      await page.waitForTimeout(2500);
      if (await page.getByRole('region', { name: 'Home', exact: true }).count()) throw new Error('dashboard still visible after opening the manager');
      await page.screenshot({ path: `${out}/desktop-dashboard-manager.png` });
    }
    await ctx.close();
  }
  ({ ctx, page } = await fresh());
  await page.getByRole('button', { name: /Open Master Chief/ }).first().click();
  await page.waitForTimeout(2500);
  if (!(await page.getByRole('tab', { name: 'Board' }).count())) await page.getByRole('button', { name: /^Tools/ }).click();
  await tab(page, 'Board'); await page.screenshot({ path: `${out}/desktop-commander-board.png` });
  await tab(page, 'Activity'); await page.screenshot({ path: `${out}/desktop-commander-activity.png` });
  await tab(page, 'Threads'); await page.screenshot({ path: `${out}/desktop-commander-threads.png` });
  await ctx.close();
} finally { await browser.close(); }
console.log(errors.length ? `console errors:\n${errors.join('\n')}` : 'no console errors');
