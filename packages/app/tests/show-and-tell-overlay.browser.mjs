// Regression: show and tell must never cover an open right-hand side panel. Needs the Vite dev server on :1420.
// Processing lives in a titlebar chip (popover on click); notice toasts use a dedicated toaster below the sheet layer.
// SHOTS=<dir> PREFIX=before|after PANELS=board,thread,project  (defaults: /tmp/show-and-tell-overlay, after, board)
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.SHOTS || '/tmp/show-and-tell-overlay'; const prefix = process.env.PREFIX || 'after';
const panels = (process.env.PANELS || 'board').split(',');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/show-and-tell-overlay.html', import.meta.url));
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failures++; };

// Every probe point (panel header buttons and content rows) must hit the panel itself, not a toast, chip or popover.
const probe = () => {
  const sheet = document.querySelector('[data-slot="sheet-content"]');
  const targets = [...document.querySelectorAll('[aria-label="Chat about this board"], [aria-label="Open in window"], [aria-label="Close panel"], [data-testid^="panel-row-"]')];
  const results = [];
  for (const e of targets) {
    const b = e.getBoundingClientRect();
    if (b.bottom <= 0 || b.top >= innerHeight) continue;
    for (const [fx, fy] of [[0.5, 0.5], [0.9, 0.5]]) {
      const x = b.x + b.width * fx, y = Math.min(b.y + b.height * fy, innerHeight - 1);
      const hit = document.elementFromPoint(x, y);
      results.push({ el: e.getAttribute('aria-label') ?? e.dataset.testid, hitPanel: !!hit && sheet.contains(hit), hit: hit ? (hit.closest('[data-sonner-toast],.show-and-tell-chip,.show-and-tell-popover')?.className ?? hit.tagName) : null });
    }
  }
  const sb = sheet.getBoundingClientRect();
  return { count: results.length, bad: results.filter(r => !r.hitPanel), sheet: [sb.x, sb.width].map(Math.round) };
};

async function open(w, h, params) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${base}/@fs${fixture}?${params}`);
  return { page, errors };
}

try {
  for (const [name, w, h] of [['narrow', 900, 700], ['wide', 1600, 1000]]) {
    for (const panel of panels) {
      for (const mode of ['open', 'midopen']) {
        const { page, errors } = await open(w, h, `panel=${panel}&startError=1${mode === 'midopen' ? '&midopen=1' : ''}`);
        await page.locator('.show-and-tell-chip').waitFor();
        await page.getByTestId('panel-row-0').waitFor();
        await page.waitForTimeout(900);
        const r = await page.evaluate(probe);
        check(r.count > 0 && r.bad.length === 0, `${name} ${panel} ${mode}: ${r.count} probe points all hit the panel (sheet x/w ${r.sheet})${r.bad.length ? ' BAD ' + JSON.stringify(r.bad) : ''}`);
        check(await page.locator('.show-and-tell-popover').count() === 0, `${name} ${panel} ${mode}: checklist popover is not open by itself`);
        const toastZ = await page.evaluate(() => { const t = [...document.querySelectorAll('[data-sonner-toaster]')].find(e => e.querySelector('.show-and-tell-card')); return t ? getComputedStyle(t).zIndex : null; });
        check(toastZ === '40', `${name} ${panel} ${mode}: show-and-tell notice toaster z-index is ${toastZ} (< sheet z-50)`);
        if (errors.length) { check(false, `page errors: ${errors}`); }
        if (panel === panels[0]) await page.screenshot({ path: `${out}/${prefix}-${mode === 'midopen' ? 'midopen-' : ''}${name}.png` });
        await page.close();
      }
    }
  }
  // No panel: chip visible, popover closed, click shows the checklist.
  for (const [name, w, h] of [['narrow', 900, 700], ['wide', 1600, 1000]]) {
    const { page } = await open(w, h, 'panel=none');
    const chip = page.locator('.show-and-tell-chip-trigger');
    await chip.waitFor();
    await page.waitForTimeout(500);
    const box = await chip.boundingBox();
    check(!!box && box.x >= 0 && box.x + box.width <= w && box.width > 0, `${name} no panel: chip visible inside the titlebar (${JSON.stringify(box && { x: Math.round(box.x), w: Math.round(box.width) })})`);
    check((await chip.getAttribute('aria-label')) === 'Processing · Transcribing', `${name} no panel: chip aria-label is the stage`);
    check(await page.locator('.show-and-tell-popover').count() === 0, `${name} no panel: popover closed by default`);
    if (name === 'wide') await page.screenshot({ path: `${out}/${prefix}-chip-closed-panel.png`, clip: { x: 0, y: 0, width: w, height: 240 } });
    await chip.click();
    await page.locator('.show-and-tell-popover').waitFor();
    check(await page.getByText('Processing show and tell').isVisible(), `${name} no panel: clicking the chip shows the checklist`);
    if (name === 'narrow') await page.screenshot({ path: `${out}/${prefix}-chip-popover.png` });
    await page.close();
  }

  // Titlebar layout: the chip keeps a usable size, never overlaps neighbours, is hit-testable and opens the popover (processing and error).
  for (const [name, w, h] of [['narrow', 900, 700], ['wide', 1600, 1000]]) {
    for (const stage of ['transcribing', 'error']) {
      const { page } = await open(w, h, `panel=none&stage=${stage}`);
      const chip = page.locator('.show-and-tell-chip-trigger');
      await chip.waitFor(); await page.waitForTimeout(400);
      const r = await page.evaluate(() => {
        const t = document.querySelector('.show-and-tell-chip-trigger'), c = t.closest('.show-and-tell-chip'), bar = document.querySelector('[data-testid="titlebar"]');
        const cb = c.getBoundingClientRect(), tb = t.getBoundingClientRect();
        const hit = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.right > cb.left + 0.5 && b.left < cb.right - 0.5 && b.bottom > cb.top + 0.5 && b.top < cb.bottom - 0.5; };
        const overlaps = [...bar.querySelectorAll('[data-testid="filter-pill"], [data-testid="agent-pill"], [data-testid="intake"], [data-testid="stats"], .titlebar-brand, .titlebar-cluster, [aria-label="Global search"], [aria-label="Settings"]')].filter(hit).map(e => e.dataset.testid || e.className || e.getAttribute('aria-label'));
        const f = document.querySelector('[data-testid="filter-pill"]').getBoundingClientRect(), settings = document.querySelector('[aria-label="Settings"]').getBoundingClientRect();
        const el = document.elementFromPoint(tb.x + tb.width / 2, tb.y + tb.height / 2);
        const short = t.querySelector('.show-and-tell-chip-short'), label = t.querySelector('.show-and-tell-chip-label');
        return { w: cb.width, h: cb.height, tw: tb.width, th: tb.height, overlaps, hitChip: t.contains(el), fitsBar: settings.right <= innerWidth && cb.right <= f.left + 0.5, filterW: f.width, text: (short && getComputedStyle(short).display !== 'none' ? short.textContent : '') + '|' + (label && getComputedStyle(label).display !== 'none' ? label.textContent : '') };
      });
      const tag = `${name} ${stage}`;
      check(r.tw >= 28 && r.th >= 24, `${tag}: chip hit target ${Math.round(r.tw)}x${Math.round(r.th)} (>= 28x24)`);
      check(r.overlaps.length === 0, `${tag}: no overlap with siblings${r.overlaps.length ? ' ' + JSON.stringify(r.overlaps) : ''}`);
      check(r.hitChip, `${tag}: elementFromPoint at the chip centre is the chip`);
      check(r.fitsBar, `${tag}: chip ends before the Everything pill and the titlebar fits the window (filter pill ${Math.round(r.filterW)}px wide)`);
      console.log(`  ${tag} visible text: ${r.text}`);
      if (stage === 'error') check(/Failed|failed/.test(r.text), `${tag}: error text readable ("${r.text}")`);
      await chip.click();
      await page.locator('.show-and-tell-popover').waitFor({ timeout: 3000 }).then(() => check(true, `${tag}: clicking the chip opens the popover`), () => check(false, `${tag}: clicking the chip opens the popover`));
      if (stage === 'error') check(await page.getByText('Analysis failed: empty response').first().isVisible().catch(() => false), `${tag}: popover shows the error`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      const shot = { transcribing: 'processing', error: 'error' }[stage];
      await page.screenshot({ path: `${out}/${prefix}-chip-${name}-${shot}.png`, clip: { x: 0, y: 0, width: Math.min(w, 900), height: 56 } });
      await page.close();
    }
  }
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
} finally { await browser.close(); }
process.exit(failures ? 1 : 0);
