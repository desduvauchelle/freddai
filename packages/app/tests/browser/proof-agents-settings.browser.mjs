// Throwaway proof harness: screenshots of Agents & accounts settings and the project sheet.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const OUT = process.env.PROOF_OUT || '/tmp/freddai-proof';
const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
try {
 const page = await browser.newPage({viewport:{width:1280,height:1500}, deviceScaleFactor:2});
 const errors=[]; page.on('pageerror',e=>errors.push(e.message)); page.on('console',m=>{if(m.type()==='error')errors.push('console: '+m.text())});
 await page.addInitScript(() => {
   const db={accounts:[
     {id:'a-codex',name:'Work',provider:'codex',color:'#3b82f6'},
     {id:'a-claude',name:'Personal',provider:'claude',color:'#b59ae9'},
     {id:'a-agy',name:'Gmail',provider:'antigravity',color:'#8ec6a2'}],
     projects:[{id:'p1',name:'Freddai',path:'/offline/freddai',color:'#5b7fd1',policy:'inherit',account:null,last:null}],
     sessions:[],preferences:{new_thread_policy:'last_selected',last_selected:'a-claude',last:null}};
   window.isTauri=true;
   window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback:()=>1,invoke:async(cmd)=>{
     if(cmd==='platform')return 'macos'; if(cmd==='snapshot')return db; if(cmd==='snapshot_since')return {...db,full:true,revision:1,hostId:'offline-proof'};
     if(cmd.startsWith('plugin:event|'))return 1;
     if(cmd==='provider_installations')return [];
     if(cmd==='auth_check')return {state:'valid'}; if(cmd==='detect_agents'||cmd==='detect_existing_sign_ins'||cmd==='load_project_order'||cmd==='companion_devices')return []; if(cmd==='save_thread_list')return null; if(cmd==='login_state')return {}; if(cmd==='satellite_mode')return false; if(cmd==='satellite_onboarding_needed')return false;
     console.error('blocked invoke '+cmd);
     throw new Error(`Offline test blocks ${cmd}`);
   }};
   window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:()=>{}};
 });
 await page.goto(process.env.PROOF_URL || 'http://127.0.0.1:1420/');
 await page.getByRole('button',{name:'More actions',exact:true}).waitFor({timeout:5000}).catch(()=>{});
 await page.getByRole('button',{name:'More actions',exact:true}).click();
 await page.getByRole('menuitem',{name:/^Settings/}).click();
 await page.getByRole('button',{name:'Agents & accounts'}).first().click();
 await page.getByText('Which agent new threads use').first().waitFor();
 await page.waitForTimeout(600);
 await page.screenshot({path:`${OUT}/settings-agents.png`});
 console.log('main text:', (await page.locator('main').first().innerText()).slice(0,1800));
 await page.getByRole('button',{name:'Choose codex · work color'}).click();
 await page.waitForTimeout(400);
 await page.screenshot({path:`${OUT}/settings-agents-color-open.png`});
 await page.keyboard.press('Escape');
 await page.waitForTimeout(300);
 await page.getByRole('button',{name:/^Actions for/}).first().click();
 await page.getByRole('menuitem',{name:/Edit name & color/}).waitFor();
 await page.waitForTimeout(300);
 await page.screenshot({path:`${OUT}/settings-agents-menu.png`});
 console.log('menu items:', await page.getByRole('menuitem').allInnerTexts());
 await page.keyboard.press('Escape');
 // Project sheet
 await page.getByRole('button',{name:'Back to threads',exact:true}).click();
 await page.getByRole('button',{name:'More actions for Freddai'}).first().click();
 await page.getByRole('menuitem',{name:/Project settings/}).click();
 await page.getByRole('heading',{name:'Agent & account'}).waitFor();
 const combo=page.getByRole('combobox',{name:/Agent for this project/}).first();
 await combo.scrollIntoViewIfNeeded();
 await page.mouse.wheel(0,400); await page.waitForTimeout(500);
 await page.screenshot({path:`${OUT}/project-sheet.png`});
 await combo.click(); await page.waitForTimeout(400);
 console.log('options:', await page.getByRole('option').allInnerTexts());
 await page.screenshot({path:`${OUT}/project-sheet-picker-open.png`});
 console.log('errors:', errors.filter(e=>!e.startsWith('console: blocked')).map(e=>e.slice(0,160)));
} finally {await browser.close();}
