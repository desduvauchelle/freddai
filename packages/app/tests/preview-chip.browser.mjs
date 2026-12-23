import {fileURLToPath} from 'node:url';
import {mkdirSync} from 'node:fs';
import assert from 'node:assert/strict';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out=process.env.FREDDAI_PREVIEW_CHIP_SCREENSHOTS || '/tmp/freddai-preview-chip';
mkdirSync(out,{recursive:true});
const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL || undefined});
const fixture=fileURLToPath(new URL('./fixtures/preview-chip.html',import.meta.url));
const base=`${process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420'}/@fs${fixture}`;
const A='http://localhost:5020/author/6b21bc0b5584d93b217f0333';
const B='http://localhost:5020/host-new/7UHC9L?page=questions';
const box=async l=>l.evaluate(e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom};});
try {
 for (const [name,width,height,mobile] of [['desktop',1100,700,false],['phone',390,844,true],['narrow',320,700,true]]) {
  const page=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base);
  await page.locator('button.preview-chip').first().waitFor({timeout:8000});
  const previews=page.locator('button.preview-chip'), exts=page.locator('button.preview-chip-external');
  assert.equal(await previews.count(),2); assert.equal(await exts.count(),2);
  for (let i=0;i<2;i++) {
   const p=await box(previews.nth(i)), x=await box(exts.nth(i));
   assert.ok(p.right<=x.x+1.5||x.right<=p.x+1.5,`${name} chip ${i} buttons overlap`);
   assert.ok(p.h>=28&&x.h>=28,`${name} heights ${p.h}/${x.h}`);
   assert.ok(x.w>=28,`${name} external width ${x.w}`);
   assert.ok(x.right<=width+0.5&&p.x>=0,`${name} chip ${i} overflows viewport`);
   assert.equal(await exts.nth(i).getAttribute('aria-label').then(l=>l.startsWith('Open ')&&l.endsWith(' in default browser')),true);
  }
  const doc=await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth);
  assert.ok(doc,`${name} page scrolls horizontally`);
  await exts.nth(1).click();
  assert.deepEqual(await page.evaluate(()=>window.__external),[B]);
  assert.deepEqual(await page.evaluate(()=>window.__preview),[]);
  await previews.nth(0).click();
  await page.waitForFunction(()=>window.__preview.length===1);
  assert.deepEqual(await page.evaluate(()=>window.__preview),[A]);
  assert.deepEqual(await page.evaluate(()=>window.__external),[B]);
  await page.screenshot({path:`${out}/${name}.png`});
  console.log(name,'ok',JSON.stringify({p:await box(previews.nth(1)),x:await box(exts.nth(1))}));
  assert.deepEqual(errors,[]);
  await page.close();
 }
 // Mac mode: the phone asked the Mac to open it, and says so.
 const mac=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
 await mac.goto(`${base}?mac=1`);
 await mac.locator('button.preview-chip-external').nth(1).click();
 const status=mac.getByRole('status');
 await status.waitFor({timeout:5000});
 assert.match(await status.textContent(),/Opened on your Mac's default browser/);
 await mac.screenshot({path:`${out}/phone-mac.png`});
 await mac.close();
 // Failure is loud: alert with the raw code.
 const fail=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
 await fail.goto(`${base}?fail=1`);
 await fail.locator('button.preview-chip-external').nth(0).click();
 const alert=fail.getByRole('alert'); await alert.waitFor({timeout:5000});
 assert.match(await alert.textContent(),/external_open_failed/);
 await fail.screenshot({path:`${out}/phone-error.png`});
 await fail.close();
} finally { await browser.close(); }
