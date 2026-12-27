import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL || undefined});
try {
  const page=await browser.newPage(); const errors=[]; page.on('pageerror',e=>errors.push(e.message));
  const fixture=fileURLToPath(new URL('./fixtures/model-configuration.html',import.meta.url));
  await page.goto(`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`);
  for(const width of [390,744,1024]) {
    await page.setViewportSize({width,height:900});
    await page.getByRole('columnheader',{name:'Smart',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,`no page overflow at ${width}`);
    await page.screenshot({path:`/tmp/freddai-model-configuration-${width}.png`,fullPage:true});
  }
  await page.getByLabel('Codex Smart model',{exact:true}).fill('sol');
  await page.getByRole('button',{name:'Save model configuration'}).click();
  await page.getByRole('status').filter({hasText:'saved for all devices'}).waitFor();
  assert.equal(JSON.parse(await page.getByLabel('Shared mapping').textContent()).codex.smart.family,'sol');
  await page.getByLabel('Assistant and difficulty',{exact:true}).click();
  const dialog=page.getByRole('dialog');
  assert.deepEqual(await dialog.getByRole('group',{name:'Difficulty'}).locator('strong').allTextContents(),['Smart','Normal','Fast','Custom']);
  await dialog.getByRole('button',{name:'Smart',exact:true}).click();
  assert.equal(JSON.parse(await page.getByLabel('Session selection').textContent()).model,'freddai-level:smart');
  await dialog.getByRole('button',{name:/^Custom/}).click();
  await dialog.getByRole('button',{name:'Fable',exact:true}).click();
  await dialog.getByRole('button',{name:'High',exact:true}).click();
  assert.deepEqual(JSON.parse(await page.getByLabel('Session selection').textContent()),{model:'fable',effort:'high'});
  assert.deepEqual(errors,[]);
  console.log('PASS shared mapping editor, four difficulty choices, Custom model and effort in the shared picker, and phone/tablet/desktop layout. No accounts or provider turns.');
} finally {await browser.close();}
