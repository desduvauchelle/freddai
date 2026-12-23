import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fileURLToPath(new URL('./fixtures/hidden-projects.html', import.meta.url))}`);
  const region = name => page.getByRole('region', { name, exact: true });
  const shotDir = process.env.SHOT_DIR || '/tmp/dashboard-eye';
  await region('AI Juicing').waitFor();
  assert.equal(await region('Play').getByRole('button', { name: /hidden projects/ }).count(), 0, 'no eye without hidden projects');
  assert.equal(await region('AI Juicing').getByRole('article', { name: 'Project old1' }).count(), 0);
  await page.getByRole("region", { name: "Projects", exact: true }).screenshot({ path: `${shotDir}/hidden-off.png` });
  assert.equal((await region('AI Juicing').getByRole('button', { name: 'Show 2 hidden projects' }).innerText()).trim(), '2', 'count shown');
  { const r = await region('AI Juicing').getByRole('button', { name: 'Show 2 hidden projects' }).boundingBox(); const g = await region('AI Juicing').locator('.home-tiles').boundingBox(); assert.ok(Math.abs(r.x + r.width - (g.x + g.width)) <= 6, 'eye flush right'); }
  await region('AI Juicing').getByRole('button', { name: 'Show 2 hidden projects' }).click();
  assert.equal(await region('AI Juicing').getByRole('article', { name: 'Project old1' }).count(), 1);
  assert.equal(await region('Play').getByRole('article').count(), 2);
  await (await page.mouse.move(0, 0), page.getByRole("region", { name: "Projects", exact: true }).screenshot({ path: `${shotDir}/hidden-on.png` }));
  await page.reload();
  assert.equal(await region('AI Juicing').getByRole('article', { name: 'Project old1' }).count(), 1, 'persisted');
  await region('AI Juicing').getByRole('button', { name: 'Hide 2 hidden projects' }).click();
  assert.equal(await region('AI Juicing').getByRole('article', { name: 'Project old1' }).count(), 0);
  console.log('hidden-projects ok');
} finally { await browser.close(); }
