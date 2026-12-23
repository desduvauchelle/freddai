// Renders the Master Chief transcript of the 2026-12-22 handoff (fixtures/chief-handoff.tsx). Needs the Vite dev server (FREDDAI_PREVIEW_URL, default :1420).
// refused: the two refused `accepted` reviews show ONE red line and the stopped threads keep their Blocked card.
// superseded: no red line and no card for the stopped threads. Screenshots go to FREDDAI_LAYOUT_SCREENSHOTS (default /tmp/freddai-chief-handoff).
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const fixture = `/@fs${fileURLToPath(new URL('./fixtures/chief-handoff.html', import.meta.url))}`;
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-chief-handoff';
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const errors = [];
const expect = (name, ok, detail) => { if (!ok) errors.push(`${name}: ${detail}`); };
try {
  for (const [name, query, width, height] of [
    ['refused-desktop', 'case=refused', 1100, 900], ['superseded-desktop', 'case=superseded', 1100, 900],
    ['refused-phone', 'case=refused&appearance=dark', 390, 844], ['superseded-phone', 'case=superseded&appearance=dark', 390, 844],
    ['refused-ipad', 'case=refused', 744, 1133],
  ]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: query.includes('dark') ? 'dark' : 'light' });
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(`${name} pageerror: ${e.message}`));
    await page.goto(`${base}${fixture}?${query}`);
    await page.waitForSelector('.native-workspace *', { timeout: 20000 });
    await page.waitForTimeout(800);
    const alerts = await page.locator('[role=alert]').allTextContents();
    const headings = await page.locator('.chief-callback-heading strong').allTextContents();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    console.log(name, JSON.stringify({ alerts, headings, overflow }));
    expect(name, overflow <= 0, `page overflows horizontally by ${overflow}px`);
    if (query.includes('case=refused')) {
      expect(name, alerts.length === 1, `expected one red line, got ${alerts.length}`);
      expect(name, /review result.*This happened 2 times\.$/.test(alerts[0] ?? ''), `unexpected alert text: ${alerts[0]}`);
      expect(name, headings.includes('Blocked'), `the Blocked card must stay after refused reviews: ${headings}`);
      // Diagnostics stay: both calls are in Tool activity, marked Failed, with the host's reason.
      const summary = page.locator('.tool-activity summary').first();
      if (await summary.count()) {
        await summary.click();
        await page.waitForTimeout(300);
        const failed = await page.locator('.tool-activity-calls').first().getByText('Failed', { exact: false }).count();
        expect(name, failed >= 2, `expected both calls marked Failed in Tool activity, got ${failed}`);
        await page.screenshot({ path: `${out}/${name}-activity.png`, fullPage: true });
      } else errors.push(`${name}: Tool activity is missing`);
    } else {
      expect(name, alerts.length === 0, `expected no red line, got ${JSON.stringify(alerts)}`);
      expect(name, !headings.some(h => /Blocked|Decision|check|Completed/i.test(h)), `no card expected for the stopped threads: ${headings}`);
    }
    await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
    await ctx.close();
  }
} finally { await browser.close(); }
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; } else console.log('ok');
