// Companion (390x844, touch) motion verification against the offline fixture client. Usage: node docs/motion-demo/verify/mobile/run.mjs
// Needs the native Vite dev server on 1420. Output (webm + png + verify.json) lands next to this file.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright');
const OUT = fileURLToPath(new URL('.', import.meta.url));
const ROOT = process.env.FREDDAI_URL || 'http://127.0.0.1:1420';
const FIXTURE = fileURLToPath(new URL('../../../../packages/app/tests/fixtures/mobile-motion.html', import.meta.url));
const chromePath = () => {
  const root = `${process.env.HOME}/Library/Caches/ms-playwright`;
  const dirs = fs.readdirSync(root).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => b.slice(9) - a.slice(9));
  for (const d of dirs) for (const sub of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) { const p = `${root}/${d}/${sub}`; if (fs.existsSync(p)) return p; }
  throw new Error('no chromium in ms-playwright cache');
};
const browser = await chromium.launch({ headless: true, executablePath: chromePath() });
const results = {};
async function scenario(name, fn, { reduced = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'dark', reducedMotion: reduced ? 'reduce' : 'no-preference', recordVideo: { dir: `${OUT}tmp-${name}`, size: { width: 390, height: 844 } } });
  const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 300))); page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  await page.goto(`${ROOT}/@fs${FIXTURE}`); await page.waitForSelector('.companion-row', { timeout: 15000 }); await page.waitForTimeout(600);
  const shot = label => page.screenshot({ path: `${OUT}${name}-${label}.png` });
  const anims = () => page.evaluate(() => document.getAnimations().map(a => a.animationName || a.transitionProperty || a.constructor.name).filter(Boolean));
  try { results[name] = await fn({ page, shot, anims }); } catch (e) { results[name] = { error: String(e).slice(0, 400) }; }
  results[name].pageErrors = errors;
  const v = page.video(); await ctx.close(); fs.renameSync(await v.path(), `${OUT}${name}.webm`); fs.rmSync(`${OUT}tmp-${name}`, { recursive: true, force: true });
}
const touch = (page, selector, type, y, x = 195) => page.evaluate(([selector, type, x, y]) => {
  const el = document.querySelector(selector); const t = new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
  el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [t], changedTouches: [t], targetTouches: type === 'touchend' ? [] : [t] }));
}, [selector, type, x, y]);

// 1. Typed send: the pending bubble flies up from the composer; typed sends never confetti.
await scenario('send', async ({ page, shot }) => {
  await page.getByRole('button', { name: /Add dark mode to the pricing page/ }).first().click();
  await page.getByRole('textbox', { name: 'Reply', exact: true }).waitFor(); await page.waitForTimeout(500);
  await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('Please also cover the annual toggle');
  await shot('typed');
  await page.evaluate(() => { window.__canvases = 0; new MutationObserver(m => m.forEach(r => r.addedNodes.forEach(n => { if (n.nodeName === 'CANVAS') window.__canvases++; }))).observe(document.body, { childList: true, subtree: true }); });
  await page.getByRole('button', { name: /^(Send reply|Queue message)$/ }).click();
  const frames = []; for (const at of [0, 60, 150, 400]) { await page.waitForTimeout(at ? at - (frames.at(-1)?.at ?? 0) : 0); await shot(`${at}ms`); frames.push({ at }); }
  const row = await page.evaluate(() => { const el = [...document.querySelectorAll('article[data-role=user]')].at(-1); return el ? { text: el.textContent.slice(0, 60), anims: el.getAnimations().length } : null; });
  return { canvasesCreated: await page.evaluate(() => window.__canvases), userRowAfter400ms: row };
});

// 2. Screen transition: threads -> conversation (forward rise) -> back (slide from the left).
await scenario('screens', async ({ page, shot, anims }) => {
  const out = {};
  await page.getByRole('button', { name: /Add dark mode to the pricing page/ }).first().click();
  await page.waitForTimeout(30); out.forward = { nav: await page.locator('.companion-body-wrap').getAttribute('data-nav'), anims: await anims() }; await shot('forward-30ms');
  await page.waitForTimeout(500); await shot('forward-settled');
  await page.getByRole('button', { name: 'Back to threads' }).click(); await page.waitForTimeout(30);
  out.back = { nav: await page.locator('.companion-body-wrap').getAttribute('data-nav'), anims: await anims() }; await shot('back-30ms');
  await page.waitForTimeout(500); await shot('back-settled');
  return out;
});

// 3. Browser sheet: open via global search, short drag springs back, long drag dismisses along the finger and the exit completes.
await scenario('sheet', async ({ page, shot }) => {
  const out = {};
  await page.getByRole('button', { name: 'Global search' }).click();
  await page.getByRole('combobox').or(page.getByRole('textbox')).first().fill('dark mode');
  await page.getByRole('dialog').getByText('Add dark mode to the pricing page').first().click();
  await page.waitForSelector('.companion-sheet-handle'); await page.waitForTimeout(500); await shot('open');
  const top = () => page.evaluate(() => Math.round(document.querySelector('main.companion').getBoundingClientRect().top));
  out.restTop = await top();
  await touch(page, '.companion-sheet-handle', 'touchstart', 100); await touch(page, '.companion-sheet-handle', 'touchmove', 150);
  await page.waitForTimeout(50); out.topWhileDragging40 = await top(); await shot('dragging');
  await touch(page, '.companion-sheet-handle', 'touchend', 150); await page.waitForTimeout(500);
  out.topAfterSpringBack = await top(); out.stillOpen = !!(await page.locator('.companion-sheet-handle').count());
  await touch(page, '.companion-sheet-handle', 'touchstart', 100); await touch(page, '.companion-sheet-handle', 'touchmove', 260);
  await page.waitForTimeout(50); out.topWhileDragging160 = await top();
  await touch(page, '.companion-sheet-handle', 'touchend', 260);
  await page.waitForTimeout(90); out.exitingAttr = await page.locator('main.companion').getAttribute('data-sheet-exiting'); await shot('exiting-90ms');
  await page.waitForTimeout(500); out.closed = !(await page.locator('.companion-sheet-handle').count()); await shot('closed');
  return out;
});

// 4. List completion ping: flip a running thread to done through the fixture client.
await scenario('ping', async ({ page, shot }) => {
  const row = () => page.locator('.companion-row', { hasText: 'Native drawer for thread list' }).first();
  const out = { before: await row().getAttribute('class') };
  await page.evaluate(() => window.__client.action({ thread: 't2', action: 'stop' }));
  await page.waitForSelector('.companion-row-celebrate', { timeout: 6000 });
  await page.waitForTimeout(150); await shot('sweep-150ms'); out.celebrating = await row().getAttribute('class'); out.badge = await row().locator('.companion-done-badge').textContent();
  await page.waitForTimeout(400); await shot('sweep-550ms');
  await page.waitForTimeout(2300); out.after = await row().getAttribute('class'); out.badgeAfter = await row().locator('.companion-done-badge').count();
  return out;
});

// 5. Reduced motion: no transforms on screen change, ping has no sweep.
await scenario('reduced', async ({ page, anims }) => {
  const out = {};
  await page.getByRole('button', { name: /Add dark mode to the pricing page/ }).first().click(); await page.waitForTimeout(20);
  out.screenAnimation = await page.evaluate(() => getComputedStyle(document.querySelector('.companion-body-wrap')).animationName);
  out.screenKeyframeHasTransform = await page.evaluate(() => [...document.getAnimations()].some(a => a.effect?.getKeyframes?.().some(k => k.transform && k.transform !== 'none')));
  await page.getByRole('button', { name: 'Back to threads' }).click();
  await page.evaluate(() => window.__client.action({ thread: 't8', action: 'stop' }));
  await page.waitForSelector('.companion-row-celebrate', { timeout: 6000 });
  out.sweepDisplay = await page.evaluate(() => getComputedStyle(document.querySelector('.companion-row-celebrate'), '::after').display);
  return out;
}, { reduced: true });

await browser.close();
fs.writeFileSync(`${OUT}verify.json`, JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
