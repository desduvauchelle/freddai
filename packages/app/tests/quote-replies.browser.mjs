// Browser regression test for quote replies: drives the quote-replies fixture per case at desktop and iPhone size, asserts the behaviour and writes screenshots.
// Needs `pnpm dev:app` on port 1420. Exits non-zero on any failed assertion.
// OUT_DIR=<dir> LABEL=after PLAYWRIGHT_MODULE=... node packages/app/tests/quote-replies.browser.mjs
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.OUT_DIR || process.argv[2] || '/tmp/quote-replies';
const label = process.env.LABEL || process.argv[3] || 'after';
const fixture = `/@fs${fileURLToPath(new URL('./fixtures/quote-replies.html', import.meta.url))}`;

const NOTE_EXCERPT = 'Only this excerpt is available';
// Per case: the text the expanded region must show, what must NOT be there, the note (if any) and whether the full text arrives asynchronously.
const cases = {
  latest: { query: 'latest', suppressed: true },
  earlier: { query: 'earlier', full: 'check the launch brief.' },
  stacked: { query: 'stacked', full: 'inventing a FAQ section.', quote: 'worried that that\'s the output' },
  missing: { query: 'missing', full: "I'm a little bit worried", absent: 'inventing a FAQ section.', note: NOTE_EXCERPT },
  older: { query: 'older', full: 'never invent sections', async: true, minLength: 600 },
  normal: { query: 'normal', full: 'must never include a FAQ section.' },
  concurrent: { query: 'concurrent', full: 'rerun the layout tests please.' },
  error: { query: 'error', full: "I'm a little bit worried", absent: 'inventing a FAQ section.', note: 'Couldn’t load the full message', async: true },
  reload: { query: 'reload', full: 'closing sentence only the full message has.', async: true },
  'stacked-dark': { query: 'stacked&theme=dark', full: 'inventing a FAQ section.' },
};
const viewports = [
  ['desktop', { viewport: { width: 1100, height: 800 } }, ''],
  ['iphone', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }, '&mobile'],
];
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const files = [];
const errors = [];
const failures = [];
let checks = 0;
try {
  for (const [vname, opts, query] of viewports) {
    for (const [name, spec] of Object.entries(cases)) {
      const tag = `${name}/${vname}`;
      const check = (ok, what) => { checks++; if (!ok) failures.push(`${tag}: ${what}`); };
      const ctx = await browser.newContext(opts);
      const page = await ctx.newPage();
      page.on('pageerror', e => errors.push(`${tag}: ${e.message}`));
      const missing = [];
      page.on('response', r => { if (r.status() >= 400) missing.push(r.url()); });
      // A failed favicon request is browser chrome, not the app; any other failed request or console error is a failure.
      const resourceErrors = [];
      page.on('console', m => { if (m.type() !== 'error') return; if (/Failed to load resource/.test(m.text())) resourceErrors.push(m.text()); else errors.push(`${tag}: ${m.text()}`); });
      await page.goto(`${base}${fixture}?case=${spec.query}${query}`);
      await page.locator('.native-message').first().waitFor({ timeout: 15000 });
      await page.waitForTimeout(1000);
      const toBottom = () => page.evaluate(() => { const v = document.querySelector('.chat-transcript'); if (v) v.scrollTop = v.scrollHeight; });
      await toBottom();
      await page.waitForTimeout(400);

      // Collapsed state: at most one quote per reply, no raw tags, no "Original not available".
      const perReply = await page.evaluate(() => [...document.querySelectorAll('.native-message')].map(m => m.querySelectorAll('.quote-block').length));
      check(perReply.every(n => n <= 1), `more than one quote button in a reply (${perReply})`);
      if (spec.suppressed) {
        check(perReply.every(n => n === 0), 'latest request repeated');
        check(await page.getByText(/team found two broken links/).isVisible(), 'missing report');
        await page.screenshot({ path: out + '/' + label + '-latest-' + vname + '.png' });
        await ctx.close();
        continue;
      }
      check(perReply.reduce((a, b) => a + b, 0) === 1, `expected exactly one quote line in the transcript, got ${perReply.reduce((a, b) => a + b, 0)}`);
      const bodyText = () => page.evaluate(() => document.body.innerText + ' ' + document.body.textContent);
      check(!(await bodyText()).includes('<voice-call'), 'page text contains "<voice-call"');
      check(!(await bodyText()).includes('Original not available'), 'page text contains "Original not available"');
      const button = page.locator('.quote-block').first();
      let file = `${out}/${label}-${name}-${vname}.png`;
      await page.screenshot({ path: file }); files.push(file);

      const state = () => button.evaluate(el => {
        const r = el.getBoundingClientRect();
        const region = document.getElementById(el.getAttribute('aria-controls'));
        const v = document.querySelector('.chat-transcript');
        return { top: r.top, height: r.height, expanded: el.getAttribute('aria-expanded'), hidden: region?.hidden, regionText: region?.innerText ?? '', status: region?.querySelector('[role=status]')?.textContent ?? '', gap: v ? v.scrollHeight - v.scrollTop - v.clientHeight : null, scrollHeight: v?.scrollHeight ?? 0, label: el.getAttribute('aria-label') };
      });
      const before = await state();
      check(before.expanded === 'false' && before.hidden === true, 'quote starts collapsed');
      check(/^Show full message from /.test(before.label), `aria-label "${before.label}"`);
      check(before.height < (vname === 'iphone' ? 60 : 40), `collapsed quote is one line (height ${before.height})`);
      if (vname === 'iphone') check(before.height >= 43.5, `tap target >= 44px (height ${before.height})`);

      await button.click();
      await page.waitForTimeout(120);
      const during = await state();
      check(during.expanded === 'true', 'click sets aria-expanded=true');
      check(Math.abs(during.top - before.top) <= 1, `quote top moved ${during.top - before.top}px on expand`);
      if (spec.async) {
        if (name !== 'error') check(/Loading full message/.test(during.status), `loading note shown while pending (got "${during.status}")`);
        check(during.regionText.trim().length > 0, 'excerpt stays visible while loading');
      }
      await page.waitForTimeout(spec.async ? 900 : 300);
      const expanded = await state();
      check(Math.abs(expanded.top - before.top) <= 1, `quote top moved ${expanded.top - before.top}px after the text arrived`);
      check(expanded.regionText.includes(spec.full), `expanded text lacks "${spec.full}" (got "${expanded.regionText.slice(0, 120)}")`);
      if (spec.absent) check(!expanded.regionText.includes(spec.absent), `expanded text unexpectedly has "${spec.absent}"`);
      if (spec.minLength) check(expanded.regionText.length >= spec.minLength, `full text too short (${expanded.regionText.length})`);
      if (spec.note) check(expanded.status === spec.note, `note "${expanded.status}" != "${spec.note}"`); else check(expanded.status === '', `unexpected note "${expanded.status}"`);
      check(expanded.gap > 2 || expanded.scrollHeight <= before.scrollHeight + 1, `transcript was scrolled to the bottom after expanding (gap ${expanded.gap})`);
      check(!(await bodyText()).includes('<voice-call'), 'expanded page text contains "<voice-call"');
      check(!(await bodyText()).includes('Original not available'), 'expanded page text contains "Original not available"');
      check(expanded.label.startsWith('Hide full message from '), `expanded aria-label "${expanded.label}"`);
      file = `${out}/${label}-${name}-${vname}-expanded.png`;
      await page.screenshot({ path: file }); files.push(file);

      // Keyboard: Enter collapses, Space expands again; focus stays on the button.
      await button.focus();
      await page.keyboard.press('Enter');
      await page.waitForTimeout(100);
      let s = await state();
      check(s.expanded === 'false', 'Enter collapses');
      check(Math.abs(s.top - before.top) <= 1, `quote top moved ${s.top - before.top}px on Enter`);
      await page.keyboard.press('Space');
      await page.waitForTimeout(150);
      s = await state();
      check(s.expanded === 'true', 'Space expands');
      check(Math.abs(s.top - before.top) <= 1, `quote top moved ${s.top - before.top}px on Space`);
      check(await button.evaluate(el => document.activeElement === el), 'focus stayed on the quote button');
      await button.click();
      await page.waitForTimeout(120);
      s = await state();
      check(s.expanded === 'false' && s.hidden === true, 'collapse hides the region');
      check(s.height < (vname === 'iphone' ? 60 : 40), `collapsed again to one line (height ${s.height})`);
      check(Math.abs(s.top - before.top) <= 1, `quote top moved ${s.top - before.top}px on collapse`);

      // Error case: the next expand retries (fixture still rejects, so the note comes back).
      if (name === 'error') { await button.click(); await page.waitForTimeout(900); s = await state(); check(s.status === spec.note, 'retry on next expand shows the note again'); }
      console.log(`${tag}: ${failures.filter(f => f.startsWith(tag)).length ? 'FAIL' : 'ok'}`);
      for (const text of resourceErrors) if (!missing.length || !missing.every(u => /favicon/.test(u))) errors.push(`${tag}: ${text} ${missing.join(' ')}`);
      await ctx.close();
    }
  }
} finally { await browser.close(); }
console.log('console/page errors:', errors.length ? '\n' + errors.join('\n') : 'none');
console.log('files written:\n' + files.join('\n'));
console.log(`quote-replies: ${checks - failures.length}/${checks} checks passed`);
if (failures.length || errors.length) {
  console.error('FAILURES:\n' + [...failures, ...errors.map(e => `console error ${e}`)].join('\n'));
  process.exit(1);
}
