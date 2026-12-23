import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
fs.mkdirSync('/tmp/scout-model-list', { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const fixture = fileURLToPath(new URL('./fixtures/scout-models.html', import.meta.url));
  for (const [n, w] of [[2, 1100], [3, 700], [0, 1100]]) {
    const page = await browser.newPage({ viewport: { width: w, height: 900 } }); const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}?n=${n}`);
    await page.getByRole('button', { name: /Show skill/ }).click();
    await page.getByTestId('step-models').waitFor({timeout:5000}).catch(async e=>{await page.screenshot({path:'/tmp/scout-model-list/debug.png'});console.log(errors,(await page.textContent('body')).slice(0,300));throw e;});
    await page.waitForTimeout(500);
    await page.screenshot({ path: `/tmp/scout-model-list/step-editor-${n}-models-${w}.png` });
    if (errors.length) console.log('pageerrors', n, errors);
    await page.close();
  }
} finally { await browser.close(); }
