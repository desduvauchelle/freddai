// Functional sanity after the memo/stable-props changes, against the MOCKED host only (headless Chromium, no real app):  node sanity.mjs
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || '/private/tmp/nb-pw/node_modules/playwright-core/index.mjs');
const base = process.env.BASE || 'http://127.0.0.1:14731';
const url = q => `${base}/@fs/Users/denisduvauchelle/Documents/code/freddai/scripts/tests/scroll-repro/fixture.html?${q}`;
const b = await chromium.launch({ headless: true });
const results = [];
const rec = (id, ok, evidence) => { results.push({ id, ok, evidence }); console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${evidence}`); };
const open = async q => { const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage(); const errs = []; p.on('console', m => { if (m.type() === 'error') errs.push(m.text().slice(0, 200)); }); p.errs = errs; await p.goto(url(q)); await p.waitForFunction(() => window.__fixtureReady === true, null, { timeout: 90000 }); return p; };
const settle = (p, ms = 1500) => p.waitForTimeout(ms);
try {
  // ---------- (i) title/status push updates exactly one tile; project rename updates exactly that tile header ----------
  let p = await open('view=home&call=0&scale=live&poll=0');
  const tiles = () => p.evaluate(() => Object.fromEntries([...document.querySelectorAll('article.home-tile')].map(t => [t.querySelector('header')?.textContent?.trim() ?? '?', t.innerText])));
  const before = await tiles();
  await p.evaluate(() => { __host.setThread('s-3-1', 'RENAMED-THREAD-XYZ', 'running'); }); await settle(p);
  const after = await tiles();
  const changed = Object.keys(after).filter(k => after[k] !== before[k]);
  const holder = Object.keys(after).filter(k => after[k].includes('RENAMED-THREAD-XYZ'));
  rec('B(i) thread title push -> exactly that tile', changed.length === 1 && holder.length === 1 && holder[0] === changed[0], `tiles whose text changed: ${JSON.stringify(changed)}; tiles containing new title: ${JSON.stringify(holder)}; total tiles ${Object.keys(after).length}`);
  const b2 = after;
  await p.evaluate(() => { __host.renameProject('p5', 'RENAMED-PROJECT-FIVE'); }); await settle(p);
  const a2 = await tiles();
  const ch2 = Object.keys(a2).filter(k => a2[k] !== b2[k]);
  rec('B(i) project rename push -> exactly that tile header', ch2.length === 1 && /RENAMED-PROJECT-FIVE/.test(ch2[0] + a2[ch2[0]]) , `changed tiles: ${JSON.stringify(ch2)}`);
  rec('B(i) no console errors', p.errs.length === 0, p.errs.length ? p.errs.join(' | ') : 'none');

  // ---------- (ii) new assistant message appended to Master Chief, transcript pinned ----------
  const T = '.studio-chief-thread .chat-transcript';
  const gap = () => p.evaluate(s => { const e = document.querySelector(s); return Math.round(e.scrollHeight - e.scrollTop - e.clientHeight); }, T);
  const g0 = await gap();
  await p.evaluate(() => __host.appendMessage('mc-thread', 'assistant', 'NEW-ASSISTANT-MESSAGE-ALPHA with a bit of text so it has height.\n\n- one\n- two\n- three')); await settle(p, 2000);
  const has = await p.evaluate(s => document.querySelector(s).innerText.includes('NEW-ASSISTANT-MESSAGE-ALPHA'), T);
  const g1 = await gap();
  rec('B(ii) appended assistant message appears + stays pinned', has && g0 <= 3 && g1 <= 3, `visible=${has}; distance from bottom before=${g0}px after=${g1}px`);

  // ---------- (iii) streaming deltas on the last message ----------
  for (const d of [' DELTA-ONE', ' DELTA-TWO', ' DELTA-THREE']) { await p.evaluate(x => __host.streamAppend('mc-thread', x), d); await p.waitForTimeout(500); }
  await settle(p, 1000);
  const txt = await p.evaluate(s => document.querySelector(s).innerText, T);
  const g2 = await gap();
  rec('B(iii) streaming deltas update last message', /DELTA-ONE.*DELTA-TWO.*DELTA-THREE/s.test(txt) && g2 <= 3, `all three deltas present in order=${/DELTA-ONE.*DELTA-TWO.*DELTA-THREE/s.test(txt)}; pinned gap=${g2}px`);

  // ---------- (v) tile actions after pushes target the CURRENT data ----------
  for (let i = 0; i < 5; i++) { await p.evaluate(i => __host.renameProject('p7', `RENAMED-SEVEN-v${i}`), i); await p.waitForTimeout(400); }
  await settle(p);
  const tile7 = p.locator('article.home-tile', { hasText: 'RENAMED-SEVEN-v4' });
  const n7 = await tile7.count();
  await p.evaluate(() => { window.__invokeLog.length = 0; });
  const btns = await tile7.first().locator('button').evaluateAll(bs => bs.map(x => x.getAttribute('aria-label') || x.textContent?.trim().slice(0, 30) || x.className.slice(0, 30)));
  console.log('tile buttons:', JSON.stringify(btns));
  // primary action: the "+" (new thread in this project)
  const plus = tile7.first().locator('button[aria-label^="New thread in"]').first();
  let primary = 'no-plus-button';
  if (await plus.count()) { await plus.click(); await p.waitForTimeout(1200); primary = await p.evaluate(() => { const t = [...document.querySelectorAll('.new-conversation-options')].map(e => (e.textContent ?? '').trim()).join(' || '); return t.includes('RENAMED-SEVEN-v4') ? `new-conversation options show project: ${JSON.stringify(t.slice(0, 60))}` : `new-conversation options STALE/missing: ${JSON.stringify(t.slice(0, 60))}`; }); }
  rec('B(v) tile primary action uses current project data', primary.startsWith('new-conversation options show'), `tiles matching current name=${n7}; buttons=${JSON.stringify(btns).slice(0, 200)}; after click: ${primary}`);
  await p.keyboard.press('Escape'); await p.waitForTimeout(500);
  const more = (await tile7.count()) ? tile7.first().locator('button[aria-label*="more" i], button[aria-label*="menu" i], button:has-text("…"), button:has-text("...")').first() : null;
  let menuEvidence = 'no-menu-button';
  if (more && await more.count()) {
    await more.click(); await p.waitForTimeout(500);
    const items = await p.locator('[role="menuitem"]').allInnerTexts(); menuEvidence = `menu items: ${items.slice(0, 8).join(' / ')}`;
    const settings = p.locator('[role="menuitem"]', { hasText: /settings/i }).first();
    if (await settings.count()) { await settings.click(); await p.waitForTimeout(1200); const shown = await p.evaluate(() => [...document.querySelectorAll('input')].map(i => i.value).filter(v => /RENAMED-SEVEN/.test(v))); menuEvidence += `; settings form input values with the project name: ${JSON.stringify(shown)}`; menuEvidence = (shown.includes('RENAMED-SEVEN-v4') ? 'OK ' : 'STALE/NONE ') + menuEvidence; }
  }
  rec('B(v) tile menu item uses current project data', menuEvidence.startsWith('OK'), menuEvidence);
  await p.context().close();

  // ---------- (iv) call=1: ribbon canvas animates + reacts to levels; mute / end fire IPC (mock only) ----------
  p = await open('view=home&call=1&scale=live&levels=0&poll=0');
  const ribbon = '.call-stage-ribbon canvas';
  const hasCanvas = await p.locator(ribbon).count();
  const sample = () => p.evaluate(s => { const c = document.querySelector(s); if (!c) return null; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0, on = 0; for (let i = 0; i < d.length; i += 4) { if (d[i + 3] > 8) { on++; h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0; } } return { h, on, w: c.width, hgt: c.height }; }, ribbon);
  const quiet = [], loud = [];
  for (let i = 0; i < 6; i++) { await p.evaluate(() => __host.emitLevel(0)); await p.waitForTimeout(80); quiet.push(await sample()); }
  for (let i = 0; i < 12; i++) { await p.evaluate(() => __host.emitLevel(0.9)); await p.waitForTimeout(40); }
  for (let i = 0; i < 6; i++) { await p.evaluate(() => __host.emitLevel(0.9)); await p.waitForTimeout(80); loud.push(await sample()); }
  const distinct = new Set([...quiet, ...loud].map(x => x && x.h)).size;
  const mq = quiet.reduce((a, x) => a + (x?.on ?? 0), 0) / quiet.length, ml = loud.reduce((a, x) => a + (x?.on ?? 0), 0) / loud.length;
  rec('B(iv) ribbon canvas animates and reacts to level events', hasCanvas > 0 && distinct > 3 && ml > mq, `canvas present=${hasCanvas}; distinct frame hashes over 12 samples=${distinct}; mean lit pixels quiet=${Math.round(mq)} loud=${Math.round(ml)}`);
  const labels = await p.evaluate(() => [...document.querySelectorAll('.call-stage button, .dashboard-call button')].map(b => b.getAttribute('aria-label') || b.title || b.textContent?.trim()));
  await p.evaluate(() => { window.__invokeLog.length = 0; });
  const mute = p.locator('.call-stage button[aria-label*="ute" i]').first();
  let muteLog = 'no-mute-button';
  if (await mute.count()) { await mute.click(); await p.waitForTimeout(600); muteLog = await p.evaluate(() => JSON.stringify(window.__invokeLog.filter(x => /^voice_call/.test(x.c)).map(x => `${x.c} ${x.a}`))); }
  rec('B(iv) mute button fires voice_call IPC', /voice_call_set_listening/.test(muteLog), `buttons=${JSON.stringify(labels).slice(0, 220)}; log=${muteLog}`);
  await p.evaluate(() => { window.__invokeLog.length = 0; });
  const end = p.locator('button[aria-label="End call"]').first(); let endLog = 'no-end-button';
  if (await end.count()) { await end.click(); await p.waitForTimeout(800); endLog = await p.evaluate(() => JSON.stringify(window.__invokeLog.filter(x => /^voice_call/.test(x.c)).map(x => x.c))); }
  rec('B(iv) end button fires voice_call_stop', /voice_call_stop/.test(endLog), endLog);
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log(`\n${results.length - bad}/${results.length} passed`);
process.exit(bad ? 1 : 0);
