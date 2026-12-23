import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const fixture = fileURLToPath(new URL('./fixtures/global-search.html', import.meta.url));
mkdirSync('/tmp/freddai-global-search', { recursive: true });
try {
  for (const width of [1440, 768, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(`http://127.0.0.1:1420/@fs${fixture}`);
    await page.getByRole('button', { name: 'Global search' }).click();
    const dialog = page.getByRole('dialog');
    const input = page.getByRole('combobox');
    await input.fill('Freddai global');
    if (await page.getByRole('option').count() !== 1) throw Error('Expected matching thread');
    await input.press('Enter');
    await page.getByText('thread:0', { exact: true }).waitFor();
    await page.keyboard.press('Control+k');
    await input.fill('Website');
    await input.press('ArrowUp');
    await input.press('Enter');
    await page.getByText('project:q', { exact: true }).waitFor();
    await page.keyboard.press('Control+k');
    await dialog.waitFor();
    await page.waitForTimeout(250);
    const box = await dialog.boundingBox();
    if (!box || box.x < 0 || box.x + box.width > width || box.y < 0 || box.y + box.height > 900) throw Error(`Dialog outside viewport: ${JSON.stringify(box)}`);
    await page.screenshot({ path: `/tmp/freddai-global-search/${width}.png` });
    await input.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.close();
    console.log(`PASS: ${width}px search, keyboard navigation, project/thread selection, bounds, dismissal`);
  }
} finally { await browser.close(); }
