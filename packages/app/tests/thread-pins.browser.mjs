import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const proof = process.env.FREDDAI_PROOF_DIR || '/tmp/freddai-pin-proof';
await mkdir(proof, { recursive: true });
try {
  for (const width of [390, 768, 1024, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/thread-pins.html', import.meta.url))}`);
    await page.getByRole('heading', { name: 'Thread pin regression proof' }).waitFor();
    for (const name of ['Desktop', 'Companion', 'Project']) {
      const section = page.getByRole('region', { name, exact: true });
      const unpin = section.getByRole('button', { name: 'Unpin thread', exact: true });
      assert.ok(await unpin.isEnabled());
      await unpin.click();
      await page.getByText('Unpinned · Selection unchanged', { exact: true }).waitFor();
      await section.getByRole('button', { name: 'Pin thread', exact: true }).click();
      await page.getByText('Pinned · Selection unchanged', { exact: true }).waitFor();
    }
    await page.screenshot({ path: `${proof}/pins-enabled-${width}.png` });
    const pin = page.getByRole('region', { name: 'Project', exact: true }).getByRole('button', { name: 'Unpin thread', exact: true });
    await pin.focus(); await page.keyboard.press('Enter');
    await page.getByText('Unpinned · Selection unchanged', { exact: true }).waitFor();
    await page.screenshot({ path: `${proof}/pins-unpinned-${width}.png` });
    await page.close();
    console.log(`PASS ${width}px: desktop, companion, project pin/unpin; keyboard unpin; selection unchanged.`);
  }
} finally { await browser.close(); }
