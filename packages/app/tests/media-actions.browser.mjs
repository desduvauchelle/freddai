// Visual check of inline video thumbnail + Download/Share overlay buttons. Needs dev server on 1420 and /tmp/showandtell-1121/media/{clip.mp4,pic.png}.
import { fileURLToPath } from 'node:url';
import { readFileSync, mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/showandtell-1121/media';
mkdirSync(out, { recursive: true });
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const fixture = fileURLToPath(new URL('./fixtures/media-actions.html', import.meta.url));
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const logs = [];
try {
  const page = await browser.newPage({ viewport: { width: 1408, height: 918 } });
  page.on('pageerror', e => logs.push('pageerror: ' + e));
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) logs.push(`${m.type()}: ${m.text()}`); });
  const invokes = [];
  await page.exposeFunction('recordInvoke', (cmd, args) => { invokes.push([cmd, args]); });
  await page.exposeFunction('readMediaChunk', (href, offset, length = 192 * 1024) => {
    const buf = readFileSync(href); const part = buf.subarray(offset, offset + length);
    return { mime: href.endsWith('.mp4') ? 'video/mp4' : 'image/png', size: buf.length, offset, data: part.toString('base64'), path: href, kind: href.endsWith('.mp4') ? 'video' : 'image' };
  });
  await page.addInitScript(() => {
    window.isTauri = true;
    window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => { window.recordInvoke(cmd, args); if (cmd === 'save_media_to_downloads') return '/Users/me/Downloads/clip.mp4'; if (cmd === 'satellite_mode') return false; return null; }, transformCallback: () => 0 };
  });
  await page.goto(`${base}/@fs${fixture}`);
  await page.locator('.generated-media-stage video').waitFor();
  await page.waitForFunction(() => { const v = document.querySelector('.generated-media-stage video'); return v && v.readyState >= 2 && v.videoWidth > 0; });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/video-thumbnail-before-click.png` });
  await page.locator('.generated-media-stage').hover();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/video-hover-buttons.png` });
  await page.locator('.generated-thumb-button').hover();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${out}/image-hover-buttons.png` });
  await page.getByRole('button', { name: /Download video/ }).click();
  await page.getByRole('status').waitFor();
  await page.screenshot({ path: `${out}/video-download-toast.png` });
  await page.getByRole('button', { name: /Share video/ }).click();
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: 'Play video: Screen capture' }).click();
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${out}/video-playing.png` });
  console.log('INVOKES', JSON.stringify(invokes.filter(i => i[0] !== 'satellite_mode')));
} finally {
  console.log('CONSOLE LOGS:\n' + logs.slice(0, 20).join('\n'));
  await browser.close();
}
