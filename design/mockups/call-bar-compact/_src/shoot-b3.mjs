import {createRequire} from 'node:module';const {chromium}=createRequire(import.meta.url)('/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright');
const d=new URL('..',import.meta.url).pathname,b=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH||undefined});
try{const p=await b.newPage({viewport:{width:1560,height:1000},deviceScaleFactor:2});p.on('pageerror',e=>console.log('ERR',e.message));
for(const dev of ['duo','std']){await p.goto(`file://${d}b-slim-bar.html?device=${dev}`);
 console.log(dev,(await p.locator('figcaption').allInnerTexts()).join(' | ').replace(/\n/g,': '));
 const f=p.locator('#main .ph');for(const[i,n]of['closed','open','error'].entries())await f.nth(i).screenshot({path:`${d}shots/b3-${dev}-${n}.png`});
 await p.locator('#more').screenshot({path:`${d}shots/b3-${dev}-states.png`})}
const f=p.locator('[data-ph]').first(),q=s=>f.locator(s);
await q('[aria-label="More options"]').click();console.log('open',await q('.opt').count());await q('.ear').click();console.log('ear',await q('.ph.listen').count());await q('[aria-label="More options"]').click();console.log('closed',await q('.opt').count());await q('[aria-label=Mute]').click();console.log('muted',await q('.ph.muted').count());
const e=p.locator('[data-ph]').nth(2);await e.locator('.ex').click();console.log('bubble',await e.locator('.ebub').count());
await p.setViewportSize({width:1980,height:900});await p.goto(`file://${d}index.html`);await p.screenshot({path:d+'shots/index-duo.png',fullPage:true});
await p.goto(`file://${d}index.html?device=std`);await p.screenshot({path:d+'shots/index-std.png',fullPage:true});
}finally{await b.close()}
