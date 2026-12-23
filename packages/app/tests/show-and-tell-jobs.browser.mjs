// Screenshots the show-and-tell jobs toasts in several states. Needs the Vite dev server on :1420.
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/show-and-tell-jobs';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const fixture = fileURLToPath(new URL('./fixtures/show-and-tell-jobs.html', import.meta.url));
  const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
  for (const [scenario, theme, file, cards] of [['a', 'light', 'a', 1], ['b', 'light', 'b', 3], ['c', 'light', 'c', 3], ['c', 'dark', 'c-dark', 3], ['d', 'light', 'd', 6], ['r', 'light', 'r', 1]]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${base}/@fs${fixture}?scenario=${scenario}&theme=${theme}&plain=1`);
    await page.locator('.show-and-tell-card').first().waitFor();
    await page.waitForTimeout(500); // let the rise-in animation finish
    assert.ok(await page.locator('.show-and-tell-card').count() >= cards, 'expected at least ' + cards + ' cards'); // r also gets a pill-error banner from the stubbed Tauri bridge
    assert.equal(await page.getByRole('button', { name: 'Show and tell' }).isEnabled(), true, 'composer button enabled while jobs run');
    assert.equal(await page.locator('.show-and-tell-dock').count(), 0, 'no fixed dock');
    const box = await page.locator('.show-and-tell-card').first().boundingBox();
    assert.ok(box.x >= 0 && box.x < 640 && box.y >= 0 && box.x + box.width <= 1280 && box.y + box.height <= 800, 'toast inside viewport, left half');
    const covered = await page.evaluate(() => { const l = document.querySelectorAll('.show-and-tell-card'); return [...l].map(c => { const b = c.getBoundingClientRect(); const e = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); if (b.y + b.height / 2 < 0) return true; /* scrolled off the top (many jobs): reported, not covered */ return !!e && c.contains(e); }); });
    assert.ok(covered.every(Boolean), `no card covered by another toast ${covered}`);
    const stop = page.locator('.show-and-tell-stop-lg');
    if (await stop.count()) assert.equal(await stop.first().evaluate(b => { const r = b.getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return b.contains(e); }), true, 'Stop button uncovered');
    const widths = await page.locator('.show-and-tell-card').evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().width)));
    assert.equal(new Set(widths).size, 1, `consistent card widths ${widths}`);
    const heights = await page.locator('.show-and-tell-card').evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().height)));
    assert.ok(heights.every(h => h >= 40), `cards not squashed ${heights}`);
    await page.screenshot({ path: `${out}/${file}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('PASS show-and-tell jobs fixtures. Screenshots in', out);
} finally { await browser.close(); }
