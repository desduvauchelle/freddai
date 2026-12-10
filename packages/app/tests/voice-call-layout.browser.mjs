import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const css = await Promise.all(['desktop.css', 'CallStage.css'].map(name => readFile(new URL(`../src/desktop/${name}`, import.meta.url), 'utf8')));
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [320, 430, 768, 1024, 1600]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.setContent(`<style>*{box-sizing:border-box}body{margin:0}${css.join('\n')}</style><main class="native-workspace"><div style="display:flex;flex-direction:column"><section class="call-stage" data-variant="composer"><div class="call-stage-status"><span class="call-stage-wave-slot"></span><span class="call-stage-phase">Listening</span><button class="call-stage-listening-toggle">Pause</button><time class="call-stage-time">0:00</time></div><div class="call-stage-secondary"></div><footer class="call-stage-controls"><button class="call-stage-button">End call</button></footer></section><form class="chat-composer"><textarea placeholder="Message your agent..."></textarea><div class="chat-composer-tools"><button>+</button></div></form></div></main>`);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const bar = await page.locator('.call-stage').boundingBox();
    const composer = await page.locator('.chat-composer').boundingBox();
    assert.ok(bar.y + bar.height <= composer.y, `${width}: call bar overlaps composer`);
    assert.ok(Math.abs(bar.x - composer.x) < 1 && Math.abs(bar.width - composer.width) < 1, `${width}: call bar must align with composer`);
    await page.close();
  }
  console.log('Voice call bar aligns without composer overlap at phone, tablet and desktop widths');
} finally { await browser.close(); }
