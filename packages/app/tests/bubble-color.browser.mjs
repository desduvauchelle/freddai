// User bubble color, plain assistant text, and the spoken part of a call reply in a bubble. Needs a dev server (FREDDAI_PREVIEW_URL, default port 1420).
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/bubble-shots';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const url = (name, query) => `${base}/@fs${fileURLToPath(new URL(`./fixtures/${name}.html`, import.meta.url))}?${query}`;
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const bg = (page, selector) => page.locator(selector).first().evaluate(el => getComputedStyle(el).backgroundColor);
try {
  for (const appearance of ['dark', 'light']) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 720 }, colorScheme: appearance });
    const page = await context.newPage();
    const thread = url('call-stage-desktop', `n=6&call=0&appearance=${appearance}`);
    await page.goto(thread);
    await page.locator('.chat-user').first().waitFor();
    assert.equal(await bg(page, '.chat-user'), 'rgb(37, 99, 235)');
    assert.equal(await bg(page, '.chat-assistant'), 'rgba(0, 0, 0, 0)');
    assert.equal(await page.locator('.voice-reply-bubble').count(), 0);
    // A change made in Settings (another window of the same app) recolors the open thread without a reload.
    const settings = await context.newPage();
    await settings.goto(url('theme-picker', `appearance=${appearance}`));
    await settings.getByLabel('Choose message bubble color').click();
    await settings.getByLabel('Message bubble color: #8b5cf6').click();
    assert.equal(await bg(settings, '.bubble-color-preview'), 'rgb(139, 92, 246)');
    await settings.screenshot({ path: `${out}/settings-${appearance}.png` });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.chat-user')).backgroundColor === 'rgb(139, 92, 246)');
    await page.screenshot({ path: `${out}/thread-${appearance}.png` });
    for (const variant of ['composer', 'pane']) {
      await page.goto(url('call-stage-desktop', `n=6&spoken=1&variant=${variant}&appearance=${appearance}`));
      const root = variant === 'pane' ? '.call-stage-chat ' : '';
      await page.locator(`${root}.voice-reply-bubble`).first().waitFor();
      assert.notEqual(await bg(page, `${root}.voice-reply-bubble`), 'rgba(0, 0, 0, 0)');
      assert.equal(await bg(page, `${root}.chat-assistant`), 'rgba(0, 0, 0, 0)');
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${out}/call-${variant}-${appearance}.png` });
    }
    await context.close();
  }
  console.log('bubble color checks passed');
} finally { await browser.close(); }
