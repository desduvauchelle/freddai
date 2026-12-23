// Screenshots a show-and-tell style user message with inline `attachment:` images. Needs the Vite dev server on :1420.
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/show-and-tell-proof';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const fixture = fileURLToPath(new URL('./fixtures/show-and-tell-attachments.html', import.meta.url));
  const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
  for (const [scenario, file] of [['mega', 'mega-thread'], ['one', 'one-bug-per-thread'], ['missing', 'missing-attachment']]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: scenario === 'mega' ? 1700 : 900 } });
    const errors = []; const warns = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'warning') warns.push(m.text()); });
    // Distinct real PNGs per attachment id so each reference is visibly the right one.
    await page.addInitScript(() => {
      const colors = ['#2f6fed', '#e2552d', '#2fa866', '#8a3fd1'];
      const labels = ['01 Sidebar badge', '02 Composer focus', '03 Settings dialog', '04 Empty state'];
      window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
        if (cmd !== 'preview_attachment') return null;
        const i = Number(args.id.slice(-1)) - 1;
        const c = document.createElement('canvas'); c.width = 960; c.height = 540;
        const g = c.getContext('2d');
        g.fillStyle = colors[i]; g.fillRect(0, 0, 960, 540);
        g.fillStyle = 'rgba(255,255,255,.25)'; g.fillRect(40, 40, 880, 70); g.fillRect(40, 140, 300, 360); g.fillRect(370, 140, 550, 360);
        g.fillStyle = '#fff'; g.font = 'bold 72px sans-serif'; g.fillText(labels[i], 60, 95 + 160);
        return c.toDataURL('image/png');
      } };
    });
    await page.goto(`${base}/@fs${fixture}?scenario=${scenario}`);
    await page.locator('.user-message-text').waitFor();
    if (scenario !== 'missing') await page.waitForFunction(() => document.querySelectorAll('img.attachment-ref-image').length > 0 && [...document.querySelectorAll('img.attachment-ref-image')].every(i => i.complete && i.naturalWidth > 0));
    else await page.locator('.attachment-missing').first().waitFor();
    assert.ok(!(await page.evaluate(() => document.body.innerText)).includes('](attachment:'), 'no raw attachment markdown visible');
    const more = page.getByRole('button', { name: 'Show more' });
    if (await more.count()) await more.click();
    if (scenario !== 'missing') await page.waitForFunction(() => [...document.querySelectorAll('img.attachment-ref-image')].every(i => i.complete && i.naturalWidth > 0));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal overflow');
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${file}.png` });
    if (scenario === 'missing') assert.ok(warns.some(w => w.includes('missing attachment')), 'console.warn emitted');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('PASS show-and-tell attachment fixtures. Screenshots in', out);
} finally { await browser.close(); }
