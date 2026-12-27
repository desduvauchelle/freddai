import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL || undefined});
try {
 const page = await browser.newPage(); const errors=[]; page.on('pageerror', e=>errors.push(e.message));
 const fixture=fileURLToPath(new URL('./fixtures/composer-agent.html',import.meta.url));
 await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`);
 for (const width of [390,744,1024,1440]) {
  await page.setViewportSize({width,height:850});
  await page.getByRole('button',{name:'Assistant and difficulty'}).click();
  const dialog=page.getByRole('dialog'); await dialog.waitFor();
  assert.deepEqual(await dialog.locator('h3').allTextContents(),['Claude Code','Codex']);
  assert.equal(await dialog.getByRole('combobox').count(),0);
  const box=await dialog.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 850);
  await dialog.evaluate(el => Promise.all(el.getAnimations({subtree:true}).map(a => a.finished)));
  await page.screenshot({path:`/tmp/freddai-assistant-${width}.png`});
  // The same two columns at every width: agents left, levels right; Custom swaps the right side for models and thinking. Stays open until Done.
  const column=name=>dialog.getByRole('group',{name}).boundingBox();
  const inside=async()=>{const b=await dialog.boundingBox(); assert.ok(b.x >= 0 && b.x + b.width <= width && b.y >= 0 && b.y + b.height <= 850,`dialog off screen at ${width}`);
   assert.equal(await dialog.evaluate(el=>[...el.querySelectorAll('.composer-agent-columns, .composer-agent-column, .composer-agent-custom')].some(c=>c.scrollWidth>c.clientWidth+1)),false,`sideways scrolling at ${width}`);};
  await dialog.getByRole('button',{name:'Claude · Preview connection',exact:true}).click();
  let left=await column('Assistant'), right=await column('Difficulty'); assert.ok(right.x >= left.x + left.width,`levels are not right of the agents at ${width}`);
  await dialog.getByRole('button',{name:/Custom/}).click();
  await dialog.getByRole('heading',{name:'Choose assistant, model and thinking'}).waitFor();
  await dialog.getByRole('group',{name:'Thinking'}).waitFor();
  left=await column('Assistant'); right=await column('Model'); assert.ok(right.x >= left.x + left.width,`models are not right of the agents at ${width}`);
  await inside();
  await page.screenshot({path:`/tmp/freddai-custom-${width}.png`});
  await dialog.getByRole('button',{name:'← Levels'}).click();
  await dialog.getByRole('group',{name:'Thinking'}).waitFor({state:'hidden'});
  await dialog.getByRole('button',{name:'Codex · Preview connection',exact:true}).click();
  await dialog.getByRole('heading',{name:'Choose assistant and level'}).waitFor();
  await inside();
  await page.screenshot({path:`/tmp/freddai-difficulty-${width}.png`});
  await dialog.getByRole('group',{name:'Difficulty'}).getByRole('button',{name:'Fast',exact:true}).click();
  await dialog.getByRole('button',{name:'Done',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  assert.match(await page.getByRole('button',{name:'Assistant and difficulty'}).textContent(),/Codex.*Fast/);
  assert.equal(await page.getByRole('textbox',{name:'Draft'}).inputValue(),'Keep this draft');
 }
 await page.getByRole('button',{name:'Assistant and difficulty'}).click();
 await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({state:'hidden'});
 await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Assistant and difficulty');
 assert.deepEqual(errors,[]);
 console.log('PASS assistant → difficulty → close at 390, 744, 1024, 1440px; draft preserved, focus restored, no runtime errors.');
} finally { await browser.close(); }
