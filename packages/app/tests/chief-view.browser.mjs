// Screenshots CommanderView for the Master Chief and a project manager. Needs the Vite dev server on :1420.
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const fixture = `/@fs${fileURLToPath(new URL('./fixtures/chief-view.html', import.meta.url))}`;
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-chief';
await mkdir(out, { recursive: true });
const shots = [
  ['manager-needs', 'scope=manager&tab=needs'], ['manager-board', 'scope=manager&tab=board'], ['manager-activity', 'scope=manager&tab=activity'],
  ['manager-threads', 'scope=manager&tab=threads'], ['manager-empty', 'scope=manager&tab=needs&empty=1'],
  ['commander-board', 'scope=commander&tab=board'], ['commander-activity', 'scope=commander&tab=activity'],
  ['manager-activity-1100', 'scope=manager&tab=activity', 1100, 750], ['manager-activity-light', 'scope=manager&tab=activity&appearance=light'],
];
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const errors = [];
try {
  for (const [name, query, width = 1440, height = 900] of shots) {
    const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: query.includes('light') ? 'light' : 'dark' });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
    page.on('response', r => { if (r.status() === 404) errors.push(`${name}: 404 ${r.url()}`); });
    page.on('pageerror', e => errors.push(`${name} pageerror: ${e.message}`));
    await page.goto(`${base}${fixture}?${query}`);
    await page.waitForSelector('.commander-view', { timeout: 15000 });
    await page.waitForSelector(query.includes('empty=1') ? '.chief-first' : '.commander-tools-body *', { timeout: 15000 });
    await page.waitForTimeout(1200);
    // No horizontal overflow in the tools body.
    const overflow = await page.evaluate(() => { const b = document.querySelector('.commander-tools-body'); return b ? b.scrollWidth - b.clientWidth : 0; });
    if (overflow > 0) errors.push(`${name}: tools body overflows horizontally by ${overflow}px`);
    await page.screenshot({ path: `${out}/${name}.png` });
    console.log('saved', name);
    await ctx.close();
  }
} finally { await browser.close(); }
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
