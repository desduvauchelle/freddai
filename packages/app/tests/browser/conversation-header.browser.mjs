// Run against the native Vite server with an isolated browser profile.
// PLAYWRIGHT_MODULE may point to an existing Playwright installation.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
import assert from 'node:assert/strict';
const browser = await chromium.launch({headless:true,
 executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
try {
 const page = await browser.newPage({viewport:{width:1440,height:900}});
 await page.addInitScript(() => {
   const db={accounts:[{id:'new',name:'Work',provider:'claude',color:'#d99573'}],projects:[{id:'p',name:'freddai',path:'/offline',color:'#aaa',policy:'inherit',account:null,last:null}],sessions:[{id:'t',project:'p',account:'',title:'The hover state for show all the threads in the left navigation should fill the entire row',status:'done',updated:100,provider_id:null,messages:[],pending:null,error:null}],preferences:{}};
   window.isTauri=true;
   window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback:()=>1,invoke:async(cmd)=>{if(cmd.startsWith('satellite_'))return false;if(cmd==='platform')return 'macos';if(cmd==='snapshot')return db;if(cmd==='snapshot_since')return {...db,full:true,revision:1,hostId:'fixture'};if(cmd.startsWith('plugin:event|'))return 1;if(cmd==='provider_installations')return [];throw new Error(`Offline test blocks ${cmd}`)}};
   window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}};
 });
 await page.goto('http://127.0.0.1:1420/');
 const back=page.getByRole('button',{name:'Back to threads',exact:true});
 if (await back.count()) await back.click();
 await page.keyboard.press('Escape');
 await page.locator('.task-row, [data-thread-id]').first().or(page.getByText('The hover state for show all the threads').first()).first().click();
 await page.locator('.pane-thread-title').waitFor();
 assert.equal(await page.locator('.conversation-header-status, .pane-title-thread .pane-project-dot').count(),0);
 assert.deepEqual(await page.locator('.pane-project-name').evaluate(el=>[getComputedStyle(el).color,getComputedStyle(el).fontWeight]),['rgb(170, 170, 170)','700']);
 assert.equal(await page.locator('.conversation-header-actions').getByRole('button',{name:/browser/i}).count(),0);
 const measure=()=>page.locator('.pane-thread-title').evaluate(el=>{const h=el.parentElement.getBoundingClientRect(),t=el.getBoundingClientRect(),a=el.nextElementSibling.getBoundingClientRect();return {width:el.clientWidth,headerWidth:h.width,gap:h.right-t.right,sameRow:a.top<t.top}});
 console.log(await measure());
 assert.ok((await measure()).gap<=20,'title spans the full header row');
 assert.ok((await measure()).sameRow,'actions sit on the breadcrumb row above the title');
 assert.equal(await page.locator('.pane-account').innerText(),'Connection removed');
 for (const width of [600,900,1120,1600]) {
   await page.setViewportSize({width,height:900});
   const actions=page.locator('.conversation-header-actions');
   const close=actions.getByRole('button',{name:'Close',exact:true});
   assert.ok(await close.evaluate(button => {
     const buttons = button.closest('.conversation-header-actions').querySelectorAll('button');
     const left = button.getBoundingClientRect().left;
     return Array.from(buttons).every(item => item === button || item.getBoundingClientRect().right + 4 <= left);
   }), `Close is the rightmost action at ${width}px`);
   await actions.getByRole('button',{name:'Thread actions'}).click();
   for (const name of ['Show browser','Show terminal','Open as page','Open in new window']) {
     await page.getByRole('menuitem',{name}).waitFor();
   }
   await page.keyboard.press('Escape');
   assert.ok((await measure()).gap<=20,`title spans full header width at ${width}px`);
 }
 const menu=page.getByRole('button',{name:'Thread actions'});
 await menu.click();
 await page.getByRole('menuitem',{name:'Show browser'}).click();
 await page.getByRole('complementary',{name:'Browser'}).waitFor();
 await menu.click();
 await page.getByRole('menuitem',{name:'Hide browser'}).click();
 await page.getByRole('complementary',{name:'Browser'}).waitFor({state:'hidden'});
 // The thread's connection was removed: the chip asks for a connection, send is blocked, and picking one unblocks the thread.
 const pane=page.locator('section:has(.pane-thread-title)').last();
 const chip=pane.locator('.composer-agent-trigger');
 const send=pane.getByRole('button',{name:'Send message'});
 assert.equal(await chip.getAttribute('data-warning'),'true');
 assert.equal(await chip.innerText(),'Choose connection');
 assert.equal(await chip.getAttribute('aria-label'),'Connection removed. Choose a connection to continue.');
 assert.ok(await send.isDisabled(),'send is blocked while no connection is chosen');
 assert.match(await pane.locator('.chat-composer-hint').innerText(),/Choose another connection to continue here, or fork the thread\./);
 assert.equal(await pane.locator('.chat-composer-hint.sr-only').count(),0,'footer hint is visible');
 if (process.env.SHOT_DIR) await page.screenshot({path:`${process.env.SHOT_DIR}/removed-connection.png`});
 await chip.click();
 await page.getByRole('dialog').getByRole('button',{name:/Work/}).first().click();
 await page.getByRole('dialog').getByRole('button',{name:'Done'}).click();
 assert.equal(await chip.getAttribute('data-warning'),null);
 assert.match(await chip.innerText(),/Work/);
 assert.equal(await page.locator('.pane-account').innerText(),'Connection removed','header stays until the thread is re-pinned');
 assert.equal(await pane.locator('.chat-composer-hint.sr-only').count(),1,'footer returns to the normal hint');
 await pane.getByRole('textbox',{name:'Message agent'}).fill('Carry on');
 assert.ok(await send.isEnabled(),'send is enabled after choosing a connection');
 if (process.env.SHOT_DIR) await page.screenshot({path:`${process.env.SHOT_DIR}/replacement-picked.png`});
 console.log('PASS header layout, rightmost Close, and thread menu actions');
} finally {await browser.close();}
