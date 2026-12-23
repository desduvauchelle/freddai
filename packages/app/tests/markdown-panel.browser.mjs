import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-md-demo/shots';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 820 } });
  const fixture = fileURLToPath(new URL('./fixtures/markdown-panel.html', import.meta.url));
  for (const theme of ['light', 'dark']) {
    await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}?theme=${theme}`);
    await page.locator('.markdown-column table').waitFor();
    const m = await page.evaluate(() => {
      const s = document.querySelector('.markdown-scroll'), f = document.querySelector('.markdown-path');
      const wrap = document.querySelector('[data-streamdown="table-wrapper"]');
      const code = document.querySelector('[data-streamdown="code-block"] pre, [data-streamdown="code-block-body"]');
      return { scrollW: s.scrollWidth, clientW: s.clientWidth, footerH: f.getBoundingClientRect().height, wrapScroll: wrap.scrollWidth, wrapClient: wrap.clientWidth, codeScroll: code.scrollWidth, codeClient: code.clientWidth, title: f.querySelector('code').title };
    });
    console.log(theme, m);
    assert.ok(m.scrollW <= m.clientW, 'preview scroller must not scroll horizontally');
    assert.ok(m.footerH <= 40, 'footer is one line');
    assert.ok(m.title.endsWith('Source of Truth.md'));
    await page.screenshot({ path: `${out}/footer-overflow-${theme}.png` });
  }
  console.log('PASS');
} finally { await browser.close(); }
