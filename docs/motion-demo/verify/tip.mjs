import { chromium, chromePath, open, finish, OUT } from './lib.mjs';
const b = await chromium.launch({ executablePath: chromePath() });
const s = await open(b, 'hover-tooltip', { w: 1920, h: 1000 }); const p = s.page;
await p.locator('.task-row').nth(0).click(); await p.getByRole('button', { name: 'Thread actions' }).first().click(); await p.waitForTimeout(250); await p.getByRole('menuitem', { name: /Open as page/i }).click(); await p.waitForTimeout(700);
await p.keyboard.press('Escape'); await p.waitForTimeout(500);
await p.locator('.task-row').nth(1).click(); await p.waitForTimeout(800);
const c = p.getByRole('button', { name: 'Close', exact: true }).first();
await p.mouse.move(900, 500); await p.waitForTimeout(200);
const t0 = Date.now(); await c.hover(); const seq = []; let seen = null;
for (let k = 0; k < 40; k++) { const v = await p.locator('[data-slot="tooltip-content"]').count(); if (v && seen === null) seen = Date.now() - t0; await p.waitForTimeout(20); }
await p.screenshot({ path: OUT + 'hover-tooltip.png' });
console.log('tooltip on Close appeared after ~', seen, 'ms (config delay 180ms)');
console.log('errors', await finish(s));
await b.close();
