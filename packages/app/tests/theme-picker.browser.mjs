// Visual check of the Appearance theme picker. Needs dev server on port 1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/theme-shots';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/theme-picker.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
try {
  for (const [appearance, theme, width] of [['dark', 'cyberpunk', 1100], ['light', 'claude-plus', 1100], ['dark', 'whatsapp', 640]]) {
    const page = await browser.newPage({ viewport: { width: width + 100, height: 1500 } });
    page.on('pageerror', e => logs.push('pageerror: ' + e));
    page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
    await page.goto(`${base}/@fs${fixture}?appearance=${appearance}&theme=${theme}&width=${width}`);
    await page.locator('.theme-choice').first().waitFor();
    if (await page.locator('.theme-choice').count() !== 18) throw new Error("expected 18 themes");
    const overflow = await page.evaluate(() => [...document.querySelectorAll('.theme-choice')].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent));
    if (overflow.length) throw new Error('overflowing cards: ' + overflow.join(', '));
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/picker-${appearance}-${width}.png`, fullPage: true });
    await page.close();
  }
} finally {
  console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
