import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// The Master Chief sheet's Board tab on phone widths, dark and light: every row is the shared thread card (full-width title, then status, project
// and time; the description only on demand), nothing overflows sideways, actions and navigation work, and the list scrolls clear of the composer.
// PLAYWRIGHT_BROWSER=webkit renders with the engine closest to the iPhone's web view.
const pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engine = pw[process.env.PLAYWRIGHT_BROWSER || 'chromium'];
const browser = await engine.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const base = `${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/chief-board.html', import.meta.url))}`;
const shots = process.env.FREDDAI_LAYOUT_SCREENSHOTS;
const FOOTER = 102;
// iPhone SE (1st gen), SE / mini, 15 / 16, Pro Max.
const sizes = [[320, 568], [375, 667], [393, 852], [440, 956]];

try {
  for (const theme of ['dark', 'light']) for (const [width, height] of sizes) {
    const at = `${width}x${height} ${theme}`, file = name => `${shots}/chief-board-${theme}-${width}-${name}.png`;
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce', isMobile: engine !== pw.firefox, hasTouch: true, deviceScaleFactor: 2 });
    await page.goto(`${base}?theme=${theme}&footer=${FOOTER}`);
    const panel = page.getByRole('tabpanel', { name: 'Board' });
    await panel.getByRole('region', { name: 'In progress' }).waitFor();

    // Counts and sections are what they were.
    const heads = await panel.locator('h3.chief-section-head').allTextContents();
    assert.deepEqual(heads, ['In progress6', 'Next2', 'Done2', 'Recurring2'], `${at}: section counts`);
    assert.equal(await panel.locator('.chief-review-rows li').count(), 2, `${at}: review rows stay at the end, uncounted`);
    assert.equal(await panel.locator('.chief-row').count(), 0, `${at}: no hand-rolled rows`);

    // Geometry of every card.
    const report = await page.evaluate(() => {
      const body = document.querySelector('.companion-sheet-body');
      const r = el => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom }; };
      return {
        body: { scrollW: body.scrollWidth, clientW: body.clientWidth, padBottom: parseFloat(getComputedStyle(body).paddingBottom) },
        doc: document.documentElement.scrollWidth,
        cards: [...document.querySelectorAll('.thread-card-wrap[data-stacked]')].map(card => {
          const title = card.querySelector('.thread-card-text > strong'), meta = card.querySelector('.thread-card-meta-row'), inner = card.querySelector('.thread-card');
          const pad = parseFloat(getComputedStyle(inner).paddingLeft) + parseFloat(getComputedStyle(inner).paddingRight);
          return {
            name: title.textContent.slice(0, 40), card: r(card), title: r(title), meta: r(meta), pad, line: parseFloat(getComputedStyle(title).lineHeight), font: parseFloat(getComputedStyle(title).fontSize),
            metaKids: [...meta.children].map(r), text: card.textContent.length,
            targets: [...card.querySelectorAll('.thread-card-foot button')].map(b => ({ label: b.getAttribute('aria-label') || b.textContent, ...r(b) })),
          };
        }),
      };
    });
    assert.ok(report.body.scrollW <= report.body.clientW + 0.5, `${at}: the list does not scroll sideways (${report.body.scrollW} > ${report.body.clientW})`);
    assert.ok(report.doc <= width + 0.5, `${at}: the page does not scroll sideways`);
    assert.equal(report.cards.length, 14, `${at}: 12 section rows and 2 review rows`);
    for (const c of report.cards) {
      const where = `${at} "${c.name}"`;
      assert.ok(c.card.x >= 0 && c.card.r <= width + 0.5, `${where}: the card fits the screen`);
      assert.ok(Math.abs(c.title.w - (c.card.w - c.pad - 2)) <= 1.5, `${where}: the title runs the full card width (${c.title.w} of ${c.card.w})`);
      assert.equal(c.font, 16, `${where}: 16px title`);
      assert.ok(c.title.h <= c.line * 2 + 1, `${where}: the title is two lines at most (${c.title.h}px)`);
      assert.ok(c.meta.y >= c.title.b - 0.5, `${where}: status, project and time sit under the title, not beside it`);
      for (const k of c.metaKids) assert.ok(k.x >= c.card.x && k.r <= c.card.r + 0.5, `${where}: meta items stay inside the card`);
      assert.ok(c.card.h <= 190, `${where}: a collapsed card stays compact (${c.card.h}px)`);
      assert.ok(c.text < 400, `${where}: no description is rendered until asked for`);
      for (const t of c.targets) assert.ok(t.h >= 44 && (t.label.includes('etails') || t.w >= 44) && t.r <= c.card.r + 0.5, `${where}: ${t.label} is a 44px target inside the card (${t.w}x${t.h})`);
    }
    if (shots) await page.screenshot({ path: file('top') });

    // Details on demand: the long prompt opens inside its card and closes again.
    const first = panel.locator('.thread-card-wrap[data-stacked]').filter({ hasText: 'Keep Master Chief' });
    assert.equal(await page.getByText('Investigate and fix Master Chief').count(), 0, `${at}: the prompt is hidden by default`);
    await first.getByRole('button', { name: 'Details' }).click();
    const details = first.locator('.thread-card-details');
    await details.waitFor();
    const d = await details.boundingBox(), fc = await first.boundingBox();
    assert.ok(d.x >= fc.x && d.x + d.width <= fc.x + fc.width + 0.5 && d.width >= fc.width - 30, `${at}: the details use the card's full width`);
    assert.ok(d.height <= height * 0.4 + 1, `${at}: long details scroll inside the card instead of taking the screen`);
    if (shots) await page.screenshot({ path: file('details') });
    await first.getByRole('button', { name: 'Hide details' }).click();
    assert.equal(await details.count(), 0, `${at}: details close again`);

    // Navigation and actions are preserved.
    await first.getByRole('button', { name: /^Open thread: Keep Master Chief/ }).click();
    assert.equal(await page.getByTestId('opened').textContent(), 't-perm', `${at}: the card opens its thread`);
    const card = title => panel.locator('.thread-card-wrap[data-stacked]').filter({ hasText: title });
    await card('Call the bank').getByRole('button', { name: 'Mark done' }).click();
    await page.waitForFunction(() => document.documentElement.dataset.saved === 'plain:done');
    await card('Connect Willowbend').getByRole('button', { name: 'Dismiss' }).click();
    await page.waitForFunction(() => document.documentElement.dataset.saved === 'towns:dropped');
    assert.deepEqual((await panel.locator('h3.chief-section-head').allTextContents()).slice(0, 3), ['In progress5', 'Next1', 'Done3'], `${at}: counts follow the actions`);
    assert.equal(await panel.locator('.chief-review-rows').getByRole('button', { name: 'Mark done' }).count(), 2, `${at}: review rows keep Mark done`);
    assert.ok(await panel.getByRole('textbox', { name: 'New to-do' }).isVisible(), `${at}: the add row is still there`);

    // Scrolling clears the composer: at the end of the list the last card and its buttons are above it and can be hit.
    const end = await page.evaluate(() => {
      const body = document.querySelector('.companion-sheet-body');
      body.scrollTop = body.scrollHeight;
      const cards = document.querySelectorAll('.thread-card-wrap[data-stacked]'), last = cards[cards.length - 1], dismiss = last.querySelector('[aria-label="Dismiss"]');
      const b = dismiss.getBoundingClientRect(), hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      return { lastBottom: last.getBoundingClientRect().bottom, composerTop: document.querySelector('[data-testid="composer"]').getBoundingClientRect().top, hit: !!hit && dismiss.contains(hit) };
    });
    assert.ok(end.lastBottom <= end.composerTop - 4, `${at}: the last card ends above the composer (${end.lastBottom} vs ${end.composerTop})`);
    assert.ok(end.hit, `${at}: the last card's Dismiss is not covered`);
    if (shots) await page.screenshot({ path: file('end') });
    await page.close();
  }
  // The Mac side panel draws the same cards compactly: one-line title, footer (Details, Mark done, Dismiss) revealed on hover or focus.
  for (const theme of ['dark', 'light']) {
    const page = await browser.newPage({ viewport: { width: 420, height: 900 }, colorScheme: theme, reducedMotion: 'reduce' });
    await page.goto(`${base}?theme=${theme}&host=desktop`);
    const card = page.locator('.thread-card-wrap[data-stacked]').filter({ hasText: 'Keep Master Chief' });
    await card.waitFor();
    assert.equal(await page.locator('.thread-card-wrap[data-stacked]').count(), 14, `desktop ${theme}: every row is a card`);
    for (const b of await page.locator('.thread-card-wrap[data-stacked]').evaluateAll(els => els.map(e => e.getBoundingClientRect().height))) assert.ok(b <= 90, `desktop ${theme}: rows stay compact, two meta lines at most (${b}px)`);
    const foot = card.locator('.thread-card-foot');
    assert.equal(await foot.evaluate(e => getComputedStyle(e).opacity), '0', `desktop ${theme}: the footer waits for hover`);
    await card.hover();
    assert.equal(await foot.evaluate(e => getComputedStyle(e).opacity), '1', `desktop ${theme}: hover shows the footer`);
    await foot.getByRole('button', { name: 'Details' }).click();
    await card.locator('.thread-card-details').waitFor();
    if (shots) await page.screenshot({ path: `${shots}/chief-board-desktop-${theme}.png` });
    await foot.getByRole('button', { name: 'Mark done' }).click();
    await page.waitForFunction(() => document.documentElement.dataset.saved === 'perm:done');
    await page.close();
  }
  console.log('chief-board: ok');
} finally { await browser.close(); }
