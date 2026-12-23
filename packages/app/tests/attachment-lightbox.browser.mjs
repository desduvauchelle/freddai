import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const png='data:image/svg+xml;utf8,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="#4a7"/></svg>');
const browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL || undefined});
try {
 const base=process.env.FREDDAI_PREVIEW_URL || 'http://127.0.0.1:1420';
 const fixture=fileURLToPath(new URL('./fixtures/attachment-lightbox.html',import.meta.url));
 const page=await browser.newPage({viewport:{width:1100,height:700}});
 await page.addInitScript(src=>{window.__TAURI_INTERNALS__={invoke:async()=>src,transformCallback:()=>0};},png);
 await page.goto(`${base}/@fs${fixture}`);
 await page.getByRole('button',{name:/Preview shot.png/}).click();
 const box=page.locator('[data-slot="dialog-content"].attachment-preview');
 await box.waitFor(); await page.getByRole('dialog').locator('img').waitFor(); await page.waitForTimeout(600);
 const bb=await box.boundingBox();
 await page.screenshot({path:process.env.FREDDAI_LIGHTBOX_SHOT||'/tmp/lightbox-fixed.png'});
 assert.ok(bb.x>=0&&bb.y>=0&&bb.x+bb.width<=1100.5&&bb.y+bb.height<=700.5,`lightbox fully on screen (${JSON.stringify(bb)})`);
 assert.ok(Math.abs(bb.x+bb.width/2-550)<2&&Math.abs(bb.y+bb.height/2-350)<2,`lightbox centred (${JSON.stringify(bb)})`);
 console.log('attachment lightbox ok',JSON.stringify(bb));
} finally { await browser.close(); }
