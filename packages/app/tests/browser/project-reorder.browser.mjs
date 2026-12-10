// Run against the native Vite server with an isolated browser profile.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
import assert from 'node:assert/strict';
const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
try {
 const page = await browser.newPage({viewport:{width:1120,height:900}});
 const errors=[]; page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(() => {
   const sessions=[];
   const db={accounts:[],projects:['a','b','c'].map(id=>({id,name:id,path:'/offline/'+id,color:'#aaa',policy:'inherit',account:null,last:null})),sessions,preferences:{last:null,workspaces:[]}};
   localStorage.setItem('freddai.read',JSON.stringify({t6:94,t7:93}));
   window.isTauri=true;
   window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback:()=>1,invoke:async(cmd)=>{
     if(cmd==='platform')return 'macos'; if(cmd==='snapshot')return db; if(cmd==='snapshot_since')return {...db,full:true,revision:1,hostId:'offline-reorder'};
     if(cmd.startsWith('plugin:event|'))return 1;
     if(cmd==='provider_installations')return [];
     if(cmd==='satellite_onboarding_needed')return false;
     if(cmd==='updater_state')return {state:'idle'};
     if(cmd==='commander_state')return {project:{id:'cmdr',name:'Commander',path:'/tmp/cmdr',objective:null,account:null,model:null},thread_id:null,status:'idle'};
     if(cmd==='voice_status')return {ready:true};
     if(cmd==='commander_proposals'||cmd==='commander_todos'||cmd==='companion_devices')return [];
     if(cmd==='save_project_order'||cmd==='save_preferences')return null;
     if(cmd==='load_project_order')return [];
     if(['day_summary','vanity_stats','notifications_settings','show_and_tell_settings_get','show_and_tell_orphans','storage_upgrade_status','satellite_mode'].includes(cmd)||cmd.startsWith('plugin:window|'))return cmd==='day_summary'?{}:null;
     throw new Error(`Offline test blocks ${cmd}`);
   }};
   window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}};
 });
 await page.goto(process.env.SIDEBAR_URL || 'http://127.0.0.1:1433/');
 await page.locator('.project-group-heading').first().waitFor({state:'attached'});
 await page.getByRole('button',{name:'Back to threads',exact:true}).click();
 await page.keyboard.press('Escape');

 const order=()=>page.locator('section[data-project-id]').evaluateAll(els=>els.map(e=>e.dataset.projectId));
 assert.deepEqual(await order(),['a','b','c']);
 const handle=await page.getByRole('button',{name:'Reorder a',exact:true}).boundingBox();
 const target=await page.locator('section[data-project-id="c"]').boundingBox();
 await page.mouse.move(handle.x+handle.width/2,handle.y+handle.height/2);
 await page.mouse.down();
 await page.mouse.move(target.x+target.width/2,target.y+target.height-2,{steps:15});
 await page.mouse.up();
 assert.deepEqual(await order(),['b','c','a']);
 await page.reload();
 await page.getByRole('button',{name:'Back to threads',exact:true}).click();
 await page.keyboard.press('Escape');
 await page.locator('section[data-project-id="a"]').waitFor();
 assert.deepEqual(await order(),['b','c','a']);
 await page.getByRole('button',{name:'Reorder a',exact:true}).focus();
 await page.keyboard.press('Alt+ArrowUp');
 assert.deepEqual(await order(),['b','a','c']);
 // Settings shares the saved order and supports pointer and keyboard moves.
 await page.getByRole('button',{name:'More actions',exact:true}).click();
 await page.getByRole('menuitem',{name:/^Settings/}).click();
 await page.getByRole('button',{name:'Projects',exact:true}).click();
 const settingsOrder=()=>page.locator('section[aria-label="No workspace"] [data-project-row]').evaluateAll(els=>els.map(e=>e.dataset.projectRow));
 assert.deepEqual(await settingsOrder(),['b','a','c']);
 const settingsHandle=await page.getByRole('button',{name:'Move c',exact:true}).boundingBox();
 const settingsTarget=await page.locator('section[aria-label="No workspace"] [data-project-row="b"]').boundingBox();
 await page.mouse.move(settingsHandle.x+settingsHandle.width/2,settingsHandle.y+settingsHandle.height/2);
 await page.mouse.down();
 await page.mouse.move(settingsTarget.x+settingsTarget.width/2,settingsTarget.y+2,{steps:15});
 await page.mouse.up();
 assert.deepEqual(await settingsOrder(),['c','b','a']);
 await page.getByRole('button',{name:'Move c',exact:true}).focus();
 await page.keyboard.press('Alt+ArrowDown');
 assert.deepEqual(await settingsOrder(),['b','c','a']);
 // Releasing outside a project must leave the saved order alone.
 const cancelHandle=await page.getByRole('button',{name:'Move a',exact:true}).boundingBox();
 await page.mouse.move(cancelHandle.x+cancelHandle.width/2,cancelHandle.y+cancelHandle.height/2);
 await page.mouse.down();
 await page.mouse.move(settingsTarget.x+settingsTarget.width/2,settingsTarget.y+2,{steps:10});
 await page.mouse.move(1100,850,{steps:10});
 await page.mouse.up();
 assert.deepEqual(await settingsOrder(),['b','c','a']);
 await page.reload();
 await page.getByRole('button',{name:'Projects',exact:true}).click();
 assert.deepEqual(await settingsOrder(),['b','c','a']);
 await page.getByRole('button',{name:'Back to threads',exact:true}).click();
 assert.deepEqual(await order(),['b','c','a']);
 assert.deepEqual(errors,[]);
 console.log('PASS: sidebar and Settings pointer reorder, persisted reload, keyboard reorder, canceled drop; no accounts or provider turns.');
} finally {await browser.close();}
