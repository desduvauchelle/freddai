import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// Master Chief below a usage reserve on a phone with the keyboard open (short viewports), a tablet and every state the host can send.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const base = `${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/chief-usage-reserve.html', import.meta.url))}`;
const shots = process.env.FREDDAI_LAYOUT_SCREENSHOTS;
// [width, height]: the visible area above an open keyboard on small and large iPhones, then an iPad.
const sizes = [[320, 300], [393, 430], [440, 540], [820, 700]];
const box = async locator => { const b = await locator.boundingBox(); assert.ok(b, 'element has no box'); return b; };

try {
  for (const [width, height] of sizes) {
    const open = async state => {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: 'dark', reducedMotion: 'reduce', isMobile: true, hasTouch: true });
      await page.goto(`${base}?state=${state}`);
      await page.getByRole('button', { name: 'Master Chief', exact: true }).click();
      await page.getByText('Stormhaven polished in place').waitFor();
      return page;
    };
    const at = `${width}x${height}`;

    // --- The reported case since the fix: sent, not queued; one line of advice above the composer.
    {
      const page = await open('notice');
      const notice = page.locator('.usage-notice');
      await notice.waitFor();
      assert.equal(await page.getByRole('region', { name: 'Message queue' }).count(), 0, `${at}: nothing is queued`);
      assert.equal(await page.getByText('Message queue paused').count(), 0, `${at}: the queue is not paused`);
      assert.equal(await page.getByText(/Waiting for usage/).count(), 0, `${at}: nothing waits for usage`);
      const n = await box(notice), c = await box(page.locator('.companion-composer'));
      assert.ok(n.height <= 30, `${at}: the notice is one compact line, got ${n.height}px`);
      assert.ok(n.x >= 0 && n.x + n.width <= width + 0.5, `${at}: the notice fits the screen`);
      assert.ok(n.y + n.height <= c.y + 0.5, `${at}: the notice sits above the composer`);
      assert.ok(c.y + c.height <= height + 0.5, `${at}: the composer stays on screen`);
      // It blocks nothing: a message goes out, once.
      const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
      await reply.fill('Plan my day');
      await page.getByRole('button', { name: 'Send reply', exact: true }).click();
      await page.getByText('Sent on LC.').waitFor();
      assert.deepEqual(await page.evaluate(() => window.fixtureSent), ['Plan my day'], `${at}: sent exactly once`);
      assert.equal(await reply.inputValue(), '', `${at}: the composer is cleared after the send`);
      await notice.waitFor();
      // Tap to read it in full: three lines at most, still above the composer.
      await notice.getByRole('button').click();
      const opened = await box(notice), after = await box(page.locator('.companion-composer'));
      assert.ok(opened.height <= 70 && opened.y + opened.height <= after.y + 0.5 && after.y + after.height <= height + 0.5, `${at}: the opened notice stays compact and above the composer`);
      if (shots) await page.screenshot({ path: `${shots}/chief-usage-notice-${at}.png` });
      await page.close();
    }

    // --- A message that still waits (a real limit, or one an older host held for the reserve): everything stays visible.
    for (const state of ['exhausted', 'legacy']) {
      const page = await open(state);
      const queue = page.getByRole('region', { name: 'Message queue' });
      await queue.waitFor();
      assert.equal(await page.locator('.usage-notice').count(), 0, `${at} ${state}: advice and a wait are never shown together`);
      const reason = queue.locator('.message-queue-waiting');
      const q = await box(queue), r = await box(reason), row = await box(queue.getByRole('listitem')), resume = await box(queue.getByRole('button', { name: 'Resume' }));
      const c = await box(page.locator('.companion-composer'));
      const lineHeight = await reason.evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
      assert.ok(r.height <= lineHeight * 2 + 1, `${at} ${state}: the reason is two lines at most, got ${r.height}px at ${lineHeight}px a line`);
      for (const [name, b] of [['reason', r], ['queued message', row], ['Resume', resume]]) {
        assert.ok(b.y >= q.y - 0.5 && b.y + b.height <= q.y + q.height + 0.5, `${at} ${state}: the ${name} is clipped by the queue panel: ${JSON.stringify({ b, q })}`);
      }
      assert.ok(q.y >= 0 && q.y + q.height <= c.y + 0.5, `${at} ${state}: the queue sits above the composer`);
      assert.ok(c.y + c.height <= height + 0.5, `${at} ${state}: the composer stays on screen`);
      assert.ok(await queue.getByText(/In Freddai, we added a better allocation/).isVisible(), `${at} ${state}: the unsent message is kept and readable`);
      if (shots) await page.screenshot({ path: `${shots}/chief-usage-${state}-${at}.png` });
      // The full reason is one tap away, and Resume sends the held message exactly once.
      await reason.click();
      assert.ok((await box(reason)).height > r.height || (await reason.evaluate(el => el.scrollHeight <= el.clientHeight + 1)), `${at} ${state}: tapping the reason opens it`);
      await queue.getByRole('button', { name: 'Resume' }).click();
      await page.getByText('Sent after Resume.').waitFor();
      await queue.waitFor({ state: 'hidden' });
      assert.equal((await page.evaluate(() => window.fixtureSent)).length, 1, `${at} ${state}: the held message is sent exactly once`);
      await page.close();
    }
  }
  console.log('PASS Master Chief usage reserve: notice is one line above the composer and blocks nothing; a held message, its reason and Resume stay visible at keyboard-open heights. Offline fixture only.');
} finally { await browser.close(); }
