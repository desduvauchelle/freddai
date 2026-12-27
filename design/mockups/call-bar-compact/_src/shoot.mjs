import {createRequire} from 'node:module';const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE||'/opt/homebrew/lib/node_modules/@playwright/cli/node_modules/playwright');
const d=new URL('..',import.meta.url).pathname,b=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH||undefined});
try{const p=await b.newPage({viewport:{width:2080,height:1000}});p.on('pageerror',e=>console.log('ERR',e.message));
for(const dev of ['duo','std'])for(const n of ['index','a-current','b-slim-bar','c-floating-pill','d-side-rail']){await p.goto(`file://${d}${n}.html?device=${dev}`);
 if(n!='index'){await p.locator('.row').first().screenshot({path:`${d}shots/${n}-${dev}.png`});console.log(dev,n,(await p.locator('.row').first().locator('figcaption').allInnerTexts()).map(t=>t.replace(/\n/g,': ')).join(' | '))}
 else await p.screenshot({path:`${d}shots/${n}-${dev}.png`,fullPage:true});}
await p.setViewportSize({width:390,height:800});await p.goto(`file://${d}index.html`);await p.screenshot({path:'/tmp/cb-m.png'});console.log('mobile overflow',await p.evaluate(()=>document.documentElement.scrollWidth));
await p.goto(`file://${d}c-floating-pill.html`);const f=p.locator('[data-ph]').first();await f.locator('.pill .lb').click();console.log('open',await f.locator('.pan').count());await f.locator('.pill .lb').click();console.log('dot',await f.locator('.bub').count());await f.locator('.bub').click();console.log('pill',await f.locator('.pill').count());
}finally{await b.close()}
