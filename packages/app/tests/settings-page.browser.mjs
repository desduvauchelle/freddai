// Settings must be a true full-page view: it replaces the main layout, the usage footer is hidden, and the document never scrolls.
// Uses the offline DesktopApp toolbar fixture (home dashboard, one account). Needs Vite on :1420 (`pnpm dev:app`).
import { fileURLToPath } from 'node:url';
const fixture = `/@fs${fileURLToPath(new URL('./fixtures/toolbar-layout.html', import.meta.url))}?long=0`;
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const failures = [];
const measure = () => {
  const box = sel => { const el = document.querySelector(sel); if (!el) return null; const r = el.getBoundingClientRect(), s = getComputedStyle(el); return { x: r.x, y: r.y, w: r.width, h: r.height, display: s.display, position: s.position, overflow: s.overflow }; };
  const se = document.scrollingElement;
  return {
    appBody: box('.app-body'), footer: box('.native-accounts'), settings: box('.settings-page'), html: box('html'), body: box('body'), root: box('#root'),
    scrollTop: se.scrollTop, scrollHeight: se.scrollHeight, innerHeight, innerWidth,
  };
};
const visible = b => !!b && b.display !== 'none' && b.w > 0 && b.h > 0;
const check = (label, m) => {
  console.log(label, JSON.stringify(m));
  const bad = [];
  if (!visible(m.settings)) bad.push('settings page not visible');
  else if (m.settings.h < m.innerHeight - 80 || m.settings.w < m.innerWidth - 1) bad.push(`settings page ${m.settings.w}x${m.settings.h} does not fill ${m.innerWidth}x${m.innerHeight}`);
  if (visible(m.appBody)) bad.push('main layout (.app-body) still visible');
  if (visible(m.footer)) bad.push('usage footer still visible above/around settings');
  if (m.scrollTop !== 0) bad.push(`document scrolled ${m.scrollTop}`);
  if (m.scrollHeight > m.innerHeight) bad.push(`document scrollHeight ${m.scrollHeight} > innerHeight ${m.innerHeight}`);
  for (const b of bad) failures.push(`${label}: ${b}`);
};
try {
  for (const via of ['shortcut', 'footer chip']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 822 } });
    page.on('pageerror', e => failures.push('pageerror: ' + e));
    await page.goto(base + fixture);
    await page.locator('.native-accounts .footer-account-button').first().waitFor();
    await page.waitForTimeout(500);
    const before = await page.evaluate(measure);
    if (!visible(before.footer) || !visible(before.appBody)) failures.push(`${via}: home view not rendered before opening settings`);
    if (via === 'shortcut') await page.keyboard.press('Meta+,'); else await page.locator('.native-accounts .footer-account-button').first().click();
    await page.locator('.settings-page').waitFor();
    await page.waitForTimeout(500);
    check(via, await page.evaluate(measure));
    await page.close();
  }
} finally { await browser.close(); }
if (failures.length) { console.error('FAILURES:\n' + failures.join('\n')); process.exit(1); }
console.log('settings page: full-page in both entry points');
