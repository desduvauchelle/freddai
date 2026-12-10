// Re-run: node docs/motion-demo/verify/run.mjs   (needs the native Vite dev server on http://localhost:1420, see README.md)
import fs from 'node:fs';
import { chromium, chromePath, open, burst, finish, OUT } from './lib.mjs';
const b = await chromium.launch({ executablePath: chromePath() });
const report = {};
const W = 1440, H = 900;
const rows = p => p.locator('.task-row');
async function openAsPage(p, i) {
  await rows(p).nth(i).click();
  await p.getByRole('button', { name: 'Thread actions' }).first().click();
  await p.getByRole('menuitem', { name: /Open as page/i }).click();
  await p.waitForTimeout(500);
}
async function scenario(name, fn, opts) {
  const s = await open(b, name, opts); let note = '';
  try { note = (await fn(s.page)) || ''; } catch (e) { note = 'SCRIPT FAILED: ' + String(e.message).split('\n')[0]; await s.page.screenshot({ path: `${OUT}${name}-FAILED.png` }).catch(() => {}); }
  const errors = await finish(s); report[name] = { note, errors }; console.log(name, '|', note, '|', errors.length ? errors : 'no console errors');
}

await scenario('dialog', async p => {
  await rows(p).first().click({ button: 'right' });
  const items = await p.getByRole('menuitem').allInnerTexts();
  const item = p.getByRole('menuitem', { name: /Move|Delete|Rename/ }).first();
  await burst(p, 'dialog-open', () => item.click());
  const dlg = p.getByRole('dialog'); const anim = await dlg.evaluate(el => ({ n: getComputedStyle(el).animationName })).catch(() => null);
  await burst(p, 'dialog-close', () => p.keyboard.press('Escape'));
  return `menu items: ${items.join(' / ')}; dialog anim: ${JSON.stringify(anim)}`;
});
await scenario('sheet', async p => {
  await burst(p, 'sheet-open', () => rows(p).first().click());
  const anim = await p.getByRole('dialog').evaluate(el => getComputedStyle(el).animationName).catch(() => null);
  await p.waitForTimeout(500);
  await burst(p, 'sheet-close', () => p.getByRole('button', { name: 'Close', exact: true }).first().click());
  return 'sheet anim: ' + anim;
});
await scenario('selection-bar', async p => {
  await openAsPage(p, 0);
  const y = []; const bar = () => p.locator('.thread-selbar').evaluate(el => ({ t: getComputedStyle(el).transform, vis: el.dataset.visible }));
  y.push(await bar());
  await burst(p, 'selection-bar-row2', () => openAsPage(p, 1));
  y.push(await bar());
  await burst(p, 'selection-bar-row3', () => openAsPage(p, 2));
  y.push(await bar());
  return 'bar transforms: ' + JSON.stringify(y);
}, { w: 1920, h: 1000 });
await scenario('send', async p => {
  await openAsPage(p, 0);
  const ta = p.locator('textarea').last(); await ta.click(); await ta.pressSequentially('Please also bump the version number', { delay: 15 });
  await p.screenshot({ path: OUT + 'send-typed.png' });
  await burst(p, 'send', () => p.locator('.chat-send').last().click());
  const canvases = await p.locator('canvas').count();
  const flight = await p.evaluate(() => window.__calls.includes('launch') || window.__calls.includes('queue_message'));
  return `send invoked backend: ${flight}; canvas elements (confetti) after send: ${canvases}`;
}, { w: 1920, h: 1000 });
await scenario('completion', async p => {
  await openAsPage(p, 1); // select a row that is not the running one
  await p.waitForTimeout(600);
  await burst(p, 'completion', async () => { await p.evaluate(() => { const t = window.__db.sessions.find(x => x.id === 't3'); t.status = 'done'; t.updated += 5; }); await p.locator('.thread-row-celebrate').first().waitFor({ timeout: 3000 }); });
  await p.waitForTimeout(300);
  const info = await p.evaluate(() => ({ celebrate: document.querySelectorAll('.thread-row-celebrate').length, text: [...document.querySelectorAll('.task-row')].map(r => r.innerText.replace(/\n/g, ' | ')) }));
  await burst(p, 'completion-late', async () => { await p.waitForTimeout(600); });
  return JSON.stringify(info);
}, { w: 1920, h: 1000 });
await scenario('hover', async p => {
  const btn = p.locator('button[data-variant="default"]:visible, button.btn-primary:visible').first();
  let r = 'no primary button found';
  if (await btn.count()) {
    const before = await btn.evaluate(el => getComputedStyle(el).transform);
    await burst(p, 'hover-primary', () => btn.hover());
    await p.waitForTimeout(300);
    const after = await btn.evaluate(el => ({ t: getComputedStyle(el).transform, tr: getComputedStyle(el).transitionDuration }));
    r = `primary button transform ${before} -> ${JSON.stringify(after)}`;
  }
  const tip = p.getByRole('button', { name: /Toggle|sidebar|New thread|Add project/i }).first();
  await p.mouse.move(700, 400);
  const t0 = Date.now(); await tip.hover();
  let seen = null; for (let i = 0; i < 40; i++) { if (await p.locator('[data-slot="tooltip-content"]:visible').count()) { seen = Date.now() - t0; break; } await p.waitForTimeout(25); }
  await p.screenshot({ path: OUT + 'hover-tooltip.png' });
  return r + `; tooltip appeared after ${seen}ms`;
});
await scenario('drop', async p => {
  await openAsPage(p, 0);
  const box = await p.locator('.chat-composer').last().boundingBox();
  const pos = { x: box.x + box.width * 0.8, y: box.y + box.height / 2 };
  await burst(p, 'drop-enter', () => p.evaluate(a => { window.__emit('tauri://drag-enter', { paths: ['/tmp/Report.pdf'], position: a }); window.__emit('tauri://drag-over', { position: a }); }, pos));
  const active = await p.locator('.chat-composer[data-drop-active="true"]').count();
  await burst(p, 'drop-drop', () => p.evaluate(a => window.__emit('tauri://drag-drop', { paths: ['/tmp/Report.pdf'], position: a }), pos));
  await p.waitForTimeout(500);
  await p.screenshot({ path: OUT + 'drop-chip.png' });
  return `composer data-drop-active elements during drag: ${active}`;
}, { w: 1920, h: 1000 });
fs.writeFileSync(OUT + 'run-report.json', JSON.stringify(report, null, 2));
await b.close();
