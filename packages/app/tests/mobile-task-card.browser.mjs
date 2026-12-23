// Visual + behavioural check of the delegated "Project task" card in the REAL MobileApp, across phone and iPad viewports.
// Run: PLAYWRIGHT_MODULE=/abs/playwright/index.mjs node packages/app/tests/mobile-task-card.browser.mjs   (dev server: pnpm dev:app)
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const url = `${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/mobile-task-card.html', import.meta.url))}`;
const out = process.env.FREDDAI_TASK_CARD_SCREENSHOTS || '/tmp/freddai-task-card';
mkdirSync(out, { recursive: true });
const viewports = [[390, 844, 'iPhone'], [320, 568, 'small-iPhone'], [820, 1180, 'iPad-portrait'], [1180, 820, 'iPad-landscape']];
const scenarios = [
  { name: 'ordinary', open: p => p.getByRole('button', { name: /^Origin chat/ }).first().click(), originText: 'ORIGIN-THREAD-BODY' },
  { name: 'masterchief', open: p => p.getByRole('button', { name: 'Master Chief', exact: true }).first().click(), originText: 'CHIEF-THREAD-BODY' },
];
const rows = [];
const fail = (ctx, msg) => { throw new Error(`[${ctx}] ${msg}`); };
const visibleCount = (page, text) => page.getByText(text).evaluateAll(els => els.filter(e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !e.closest('[hidden]'); }).length);

try {
  for (const [width, height, label] of viewports) for (const sc of scenarios) {
    const ctx = `${sc.name} ${width}x${height}`;
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: 'dark', reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(url);
    await sc.open(page);
    const cardSel = 'button[aria-label^="Open thread:"]';
    await page.locator(cardSel).first().waitFor({ timeout: 10_000 });
    await page.waitForFunction(n => document.querySelectorAll('button[aria-label^="Open thread:"]').length >= n, 3);
    const cards = page.locator(cardSel);
    assert.equal(await cards.count(), 3, `${ctx}: expected 3 Project task cards`);

    const info = await cards.evaluateAll(els => els.map(card => {
      const r = card.getBoundingClientRect();
      const model = card.querySelector('[data-testid="thread-card-model"]');
      const meta = model?.closest('.thread-card-meta');
      const mr = meta?.getBoundingClientRect();
      // Every scrolling ancestor must have no horizontal overflow.
      const ancestors = []; for (let a = card.parentElement; a && a !== document.documentElement; a = a.parentElement) ancestors.push({ cls: a.className?.toString().slice(0, 40), over: a.scrollWidth - a.clientWidth });
      const status = card.querySelector('.thread-card-status')?.getBoundingClientRect();
      const metaClipped = meta ? meta.scrollWidth > meta.clientWidth : null;
      return { text: card.textContent, left: r.left, right: r.right, over: card.scrollWidth - card.clientWidth, model: model?.textContent, known: model?.getAttribute('data-model-known'),
        metaH: mr?.height, metaRight: mr?.right, statusLeft: status?.left, metaClipped, ancestors, title: card.querySelector('strong')?.textContent };
    }));
    info.forEach((c, i) => {
      const id = `${ctx} card${i + 1}`;
      if (!(c.left >= 0 && c.right <= width)) fail(id, `card outside viewport: ${c.left}..${c.right} of ${width}`);
      if (c.over > 0) fail(id, `card horizontal overflow ${c.over}px`);
      for (const a of c.ancestors) if (a.over > 0) fail(id, `ancestor .${a.cls} horizontal overflow ${a.over}px`);
      if (!(c.metaH < 20)) fail(id, `meta line is not a single line: height ${c.metaH}px`);
      if (!(c.metaRight <= c.statusLeft + 0.5)) fail(id, `meta line overlaps the status pill: ${c.metaRight} > ${c.statusLeft}`);
    });
    const [c1, c2] = info;
    if (!c1.text.includes('Lucy hook step proposal')) fail(ctx, 'card1 lacks task title');
    if (!c1.text.includes('recursive-engine')) fail(ctx, 'card1 lacks project name');
    if (c1.model !== 'Codex · LC · Smart') fail(ctx, `card1 model text is ${JSON.stringify(c1.model)}`);
    if (c1.known !== 'true') fail(ctx, `card1 data-model-known=${c1.known}`);
    if (c1.text.includes('RS Luc') || c1.text.includes('Fast')) fail(ctx, `card1 leaks origin model: ${c1.text}`);
    if (c2.model !== 'Model unavailable' || c2.known !== 'false') fail(ctx, `card2 model is ${JSON.stringify(c2.model)} known=${c2.known}`);
    const c3 = info[2];
    const longModelVisible = c3.metaClipped ? 'meta clipped with ellipsis (model label may be cut off)' : 'meta fits';
    await page.screenshot({ path: `${out}/${sc.name}-${width}x${height}.png` });

    // d. open the first card
    await cards.first().click();
    await page.waitForFunction(() => document.body.innerText.includes('DELEGATED-THREAD-BODY'), null, { timeout: 10_000 });
    const delegatedVisible = await visibleCount(page, 'DELEGATED-THREAD-BODY');
    const originVisible = await visibleCount(page, sc.originText);
    if (delegatedVisible < 1) fail(ctx, 'delegated thread body not visible after opening');
    if (originVisible !== 0) fail(ctx, `${sc.originText} still visible after opening delegated thread`);
    const titleInDom = await page.evaluate(() => [...document.querySelectorAll('h1,h2,[role=heading],header')].map(e => e.textContent.trim()).filter(Boolean));
    await page.screenshot({ path: `${out}/${sc.name}-${width}x${height}-opened.png` });
    // Return: the native shell's navBack is not drivable here, but the web layer renders a "Close conversation" button on the sheet (same closeThreadSheet path).
    let back = 'not drivable (no web close/back button)';
    const close = page.getByRole('button', { name: 'Close conversation' });
    if (await close.count()) {
      await close.first().click();
      await page.waitForFunction(t => document.body.innerText.includes(t), sc.originText, { timeout: 5000 }).catch(() => {});
      const shown = await visibleCount(page, sc.originText);
      if (shown < 1) fail(ctx, 'origin not showing after closing the delegated thread');
      if ((await visibleCount(page, 'DELEGATED-THREAD-BODY')) !== 0) fail(ctx, 'delegated thread still showing after close');
      back = 'web "Close conversation" returned to origin';
    }
    if (errors.length) fail(ctx, `page errors: ${errors.join('; ')}`);
    rows.push({ ctx, c1: c1.model, c2: c2.model, longCard: longModelVisible, headings: titleInDom.join(' | ').slice(0, 80), back });
    await page.close();
  }
  console.table(rows);
  console.log(`PASS mobile task card at ${viewports.map(v => v.slice(0, 2).join('x')).join(', ')}; screenshots in ${out}`);
} finally { await browser.close(); }
