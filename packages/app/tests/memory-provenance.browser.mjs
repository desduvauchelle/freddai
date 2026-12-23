import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = fileURLToPath(new URL('../../../output/memory-provenance/', import.meta.url));
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
 for (const theme of ['light','dark']) for (const width of [1200, 820]) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await page.goto(`http://127.0.0.1:1420/@fs${fileURLToPath(new URL('./fixtures/memory-provenance.html',import.meta.url))}?theme=${theme}`);
  await page.getByText('Prefers short replies').waitFor();
  await page.getByRole('button',{name:/Show source for memory: Prefers/}).click();
  await page.getByRole('checkbox',{name:/Show replaced/}).check();
  await page.getByRole('button',{name:/Show source for memory: Lives in Paris/}).click();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `overflow at ${width}`);
  await page.screenshot({ path: `${out}memory-${theme}-${width}.png`, fullPage: true });
  await page.close(); console.log(`memory ${theme} ${width} ok`);
 }
} finally { await browser.close(); }
