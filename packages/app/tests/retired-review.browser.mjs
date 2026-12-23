import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-retired-review';
const fixture = name => `${base}/@fs${fileURLToPath(new URL(`./fixtures/${name}.html`, import.meta.url))}`;
const legacy = { proactive_review: { incomplete: null, cards: [{
  id: 'legacy', project: 'release', project_name: 'Release', noticed: 'Old workflow suggestion',
  fix: 'Use a template.', proof: { thread: 'release', message: 'owner', at: 1797015600000, quote: 'Old owner quote' },
}] } };
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
await mkdir(out, { recursive: true });

async function checkNoReview(page) {
  assert.equal(await page.getByRole('region', { name: 'Daily workflow review' }).count(), 0);
  assert.equal(await page.getByText('Old workflow suggestion').count(), 0);
}

try {
  const desktop = await browser.newPage({ viewport: { width: 940, height: 940 } });
  desktop.setDefaultTimeout(12_000);
  await desktop.addInitScript(data => { window.legacyChiefState = data; }, legacy);
  await desktop.goto(fixture('commander-decisions'));
  const proposal = desktop.getByRole('article', { name: /Proposal:.*Weekly release check/ });
  await proposal.waitFor();
  await checkNoReview(desktop);
  await proposal.getByRole('button', { name: 'Yes' }).click();
  const decision = desktop.getByLabel('Approved: save the schedule "Weekly release check"');
  await decision.waitFor();
  await desktop.evaluate(() => window.__send('Please send a follow-up.'));
  await desktop.getByText('Got it, here is a newer assistant message.').waitFor();
  await decision.waitFor();
  await checkNoReview(desktop);
  await desktop.screenshot({ path: `${out}/mac-chat.png`, animations: 'disabled' });

  for (const [name, width, height] of [['iphone', 430, 932], ['ipad-mini', 744, 1133], ['ipad-pro', 1024, 1366]]) {
    const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
      colorScheme: name === 'iphone' ? 'dark' : 'light' });
    page.setDefaultTimeout(12_000);
    await page.addInitScript(data => { window.legacyChiefState = data; }, legacy);
    await page.goto(`${fixture('commander-footer')}?idle`);
    await page.getByRole('button', { name: 'Master Chief', exact: true }).click();
    const approval = page.getByRole('region', { name: 'Agent request' });
    await approval.getByRole('button', { name: 'Allow once' }).waitFor();
    await checkNoReview(page);
    await page.screenshot({ path: `${out}/${name}-approval.png`, animations: 'disabled' });
    await approval.getByRole('button', { name: 'Allow once' }).click();
    await page.getByText('The command was approved.').waitFor();
    await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('Please send a follow-up.');
    await page.getByRole('button', { name: 'Send reply', exact: true }).click();
    await page.getByText('Here is the next ordinary reply.').waitFor();
    await checkNoReview(page);
    await page.screenshot({ path: `${out}/${name}-chat.png`, animations: 'disabled' });
    await page.close();
  }
} finally {
  await browser.close();
}
console.log('Legacy review payload ignored on desktop, iPhone, iPad mini and iPad Pro. Normal chat and both approval paths passed.');
