// Toolbar layout check against the real DesktopApp (offline native-like fixture). Needs Vite on :1420.
// TOOLBAR_SHOTS=<dir> (required) TOOLBAR_ASSERT=1 makes violations fail the script; otherwise they are only reported.
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const fixture = `/@fs${fileURLToPath(new URL('./fixtures/toolbar-layout.html', import.meta.url))}`;
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.TOOLBAR_SHOTS;
if (!out) throw new Error('set TOOLBAR_SHOTS to an output directory');
const strict = process.env.TOOLBAR_ASSERT === '1';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const failures = [];
const note = (ok, message) => { if (!ok) failures.push(message); };

const measure = () => {
  const header = document.querySelector('header.app-titlebar');
  const hr = header.getBoundingClientRect();
  const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const controls = [...header.querySelectorAll('button, a[href], input, [role=button]')].filter(visible);
  const rects = controls.map(el => { const r = el.getBoundingClientRect(); return { name: el.getAttribute('aria-label') || el.textContent.trim() || el.title, x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }; });
  const overlaps = [], outside = [];
  for (let i = 0; i < rects.length; i++) {
    const a = rects[i];
    if (a.x < hr.left - 0.5 || a.r > hr.right + 0.5 || a.y < hr.top - 0.5 || a.b > hr.bottom + 0.5) outside.push(a.name);
    for (let j = i + 1; j < rects.length; j++) {
      const b = rects[j];
      if (Math.min(a.r, b.r) - Math.max(a.x, b.x) > 0.5 && Math.min(a.b, b.b) - Math.max(a.y, b.y) > 0.5) overlaps.push(`${a.name} x ${b.name}`);
    }
  }
  const stats = header.querySelector('.titlebar-thread-stats');
  return {
    density: header.dataset.density ?? null,
    overflow: header.scrollWidth - header.clientWidth,
    overlaps, outside, names: rects.map(r => r.name),
    heights: [...new Set(rects.map(r => Math.round(r.h)))],
    statsVisible: !!stats && visible(stats),
    macos: !!document.querySelector('.native-macos'),
    labels: ['Global search', 'New thread', 'Settings', 'Dashboard', 'View options', 'Intake'].filter(n => !rects.some(r => r.name === n)),
  };
};

async function run(width, scheme, tag, extra) {
  const ctx = await browser.newContext({ viewport: { width, height: 800 }, colorScheme: scheme, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(a => { localStorage.setItem('freddai.appearance', a); }, scheme);
  await page.goto(`${base}${fixture}`);
  await page.waitForSelector('header.app-titlebar .studio-select', { timeout: 20000 });
  await page.waitForTimeout(1500);
  if (extra) await extra(page);
  const m = await page.evaluate(measure);
  await page.screenshot({ path: `${out}/${tag}.png`, clip: { x: 0, y: 0, width, height: 140 } });
  console.log(`${tag}: width=${width} scheme=${scheme} density=${m.density} overflow=${m.overflow}px overlaps=${m.overlaps.length} outside=${m.outside.length} statsVisible=${m.statsVisible} heights=${m.heights} macos=${m.macos} missing=${m.labels.join('|') || '-'}`);
  if (m.overlaps.length) console.log('  overlaps:', m.overlaps.join('; '));
  if (m.outside.length) console.log('  outside:', m.outside.join('; '));
  note(m.overflow <= 0, `${tag}: header overflows by ${m.overflow}px`);
  note(m.overlaps.length === 0, `${tag}: overlapping controls ${m.overlaps.join('; ')}`);
  note(m.outside.length === 0, `${tag}: controls outside header ${m.outside.join('; ')}`);
  note(m.macos, `${tag}: root lacks native-macos`);
  note(m.labels.length === 0, `${tag}: missing controls ${m.labels.join(', ')}`);
  note(errors.length === 0, `${tag}: page errors ${errors.join('; ')}`);
  if (m.density !== null) {
    if (Number(m.density) >= 1) note(!m.statsVisible, `${tag}: stats visible at density ${m.density}`);
    if (width === 1440 && scheme === 'light') note(m.statsVisible && m.density === '0', `${tag}: stats should be visible at density 0 (density=${m.density}, visible=${m.statsVisible})`);
  } else if (strict) note(false, `${tag}: no data-density attribute`);
  await ctx.close();
}

try {
  for (const w of [1440, 1100, 900, 720]) await run(w, 'light', `toolbar-${w}-light`);
  if (strict) {
    for (const w of [1440, 720]) await run(w, 'dark', `toolbar-${w}-dark`);
    await run(1440, 'light', 'toolbar-1440-hover', async page => { await page.hover('header [aria-label="Global search"]'); await page.waitForTimeout(400); });
    await run(1440, 'light', 'toolbar-1440-focus', async page => {
      await page.focus('header [aria-label="Global search"]'); await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
      await page.waitForTimeout(300);
    });
  }
} finally { await browser.close(); }
if (failures.length) {
  console.log(`${strict ? 'FAIL' : 'REPORT (not failing)'}: ${failures.length} violation(s)`);
  for (const f of failures) console.log(' - ' + f);
  if (strict) process.exit(1);
} else console.log('PASS: no layout violations');
