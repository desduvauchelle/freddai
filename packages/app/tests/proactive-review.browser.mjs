import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const base = process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
const out = process.env.FREDDAI_LAYOUT_SCREENSHOTS || '/tmp/freddai-proactive-review';
const review = JSON.parse(await readFile(process.env.FREDDAI_REVIEW_UI_FIXTURE, 'utf8'));
const browser = await chromium.launch({ channel: 'chrome' });
const fixture = (name) => `${base}/@fs${fileURLToPath(new URL(`./fixtures/${name}.html`, import.meta.url))}`;
const cardName = (card) => `Suggestion for ${card.project_name}`;
await mkdir(out, { recursive: true });

try {
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 1050 }, reducedMotion: 'reduce' });
  desktop.setDefaultTimeout(10_000);
  await desktop.addInitScript(data => { window.reviewFixture = data; }, review);
  await desktop.goto(fixture('master-chief'));
  await desktop.getByRole('button', { name: /Open Master Chief/ }).first().click();
  const section = desktop.getByRole('region', { name: 'Daily workflow review' });
  const source = review.cards[0];
  const first = section.getByRole('article', { name: cardName(source) });
  await first.getByText(source.proof.quote, { exact: true }).waitFor();
  assert.equal(await section.getByRole('article').count(), review.cards.length);
  assert.equal(await first.getByRole('link').getAttribute('href'), `freddai://thread/${source.proof.thread}`);
  assert.equal(await first.locator('time').getAttribute('datetime'), new Date(source.proof.at).toISOString());
  await section.scrollIntoViewIfNeeded();
  await desktop.screenshot({ path: `${out}/master-chief-review.png` });
  console.log('Desktop review cards rendered');
  await first.getByRole('link').click();
  await desktop.getByRole('dialog').getByText(source.proof.quote, { exact: true }).waitFor();
  console.log('Source link opened');
  await desktop.keyboard.press('Escape');
  await first.getByRole('button', { name: 'Explore' }).click();
  await desktop.getByRole('dialog').getByText(`Explore with evidence: ${source.proof.quote}`).waitFor();
  console.log('Explore opened');
  await desktop.keyboard.press('Escape');
  await first.getByRole('button', { name: 'Create task' }).click();
  await first.waitFor({ state: 'hidden' });
  const second = section.getByRole('article', { name: cardName(review.cards[1]) });
  await second.getByRole('button', { name: 'Dismiss' }).click();
  await section.waitFor({ state: 'hidden' });
  assert.deepEqual(await desktop.evaluate(() => window.__reviewActions), [
    { id: source.id, action: 'explore' }, { id: source.id, action: 'create_task' },
    { id: review.cards[1].id, action: 'dismiss' },
  ]);
  await desktop.close();

  const incomplete = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  incomplete.setDefaultTimeout(10_000);
  await incomplete.addInitScript(() => {
    window.reviewFixture = { cards: [], incomplete: 'Could not read a project transcript.' };
  });
  await incomplete.goto(fixture('master-chief'));
  await incomplete.getByRole('button', { name: /Open Master Chief/ }).first().click();
  const partial = incomplete.getByRole('region', { name: 'Daily workflow review' });
  await partial.getByRole('status').getByText('Review incomplete. Could not read a project transcript.').waitFor();
  assert.equal(await partial.getByRole('article').count(), 0);
  await incomplete.close();

  for (const width of [390, 768, 1024]) {
    const mobile = await browser.newPage({
      viewport: { width, height: 900 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
    });
    mobile.setDefaultTimeout(10_000);
    await mobile.addInitScript(data => { window.reviewFixture = data; }, review);
    await mobile.goto(`${fixture('commander-footer')}?idle`);
    await mobile.getByRole('button', { name: 'Master Chief', exact: true }).click();
    const cards = mobile.getByRole('region', { name: 'Daily workflow review' });
    await cards.getByText(source.proof.quote, { exact: true }).waitFor();
    const rect = await cards.boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= width, `Cards fit ${width}px`);
    if (width === 390) {
      await cards.scrollIntoViewIfNeeded();
      await mobile.screenshot({ path: `${out}/companion-review.png` });
    }
    await cards.getByRole('button', { name: 'Dismiss' }).last().click();
    await cards.getByRole('article', { name: cardName(review.cards[1]) }).waitFor({ state: 'hidden' });
    await mobile.close();
  }
} finally {
  await browser.close();
}
console.log('Passed global Master Chief card rendering, proof navigation, Explore, Create task, Dismiss and incomplete access. Companion layout passed at 390, 768 and 1024 px.');
