/* Scenario state machines. All scenarios use placement B (on-demand Desk drawer). */
const $ = s => document.querySelector(s);
const Q = new URLSearchParams(location.search);
let dev = Q.get('d') || (innerWidth < 700 ? 'phone' : 'mac');
let si = (+Q.get('s') || 1) - 1, st = (+Q.get('n') || 1) - 1;
let ui = {}, hotOn = true;
const ROWS = ['lc','rc','cal','mail','drive','me'], COLS = ['Read','Add','Change','Send','Delete'];
let rules = [['Auto','Auto','Ask','Ask','Never'],['Auto','Auto','Ask','Ask','Never'],['Auto','Auto','Ask','Ask','Never'],['Auto','Auto','Ask','Ask','Never'],['Auto','Auto','Ask','Ask','Never'],['Auto','Auto','Auto','Ask','Ask']];
const go = (n, a='') => `data-go="${n}" ${a}`;
const bar = (...b) => `<div class="btns">${b.join('')}</div>`;
const sec = t => `<div class="dsec">${t}</div>`;

/* ---------- shared chat ---------- */
const projChat = () => K.u('Can you tighten the intro of the Lucy agents post?') + K.a('Done: cut it from 180 to 120 words and kept the example. Want a punchier headline too?') + K.u('Yes, give me three options') + K.a('1. Lucy runs your back office<br>2. What an AI ops teammate actually does<br>3. Stop copying data between tools');
const chiefChat = () => K.a('Morning. Today: Acme Learning renewal call at 09:45, standup at 11:00.');
const PROJ = {kind:'proj', proj:'Recursive', title:'Blog post: Lucy agents'}, CHIEF = {kind:'chief'};

/* ---------- ledgers ---------- */
const DONE6 = [
 ['09:12','Archived 14 newsletters','mail','by Freddy (background)',''],['09:30','Added blog outline note to Recursive project','rc','by Freddy (background)',''],
 ['09:41','Task created: review Pricing page copy','rc','by Freddy (background)',''],['10:02','Personal to-do: renew passport','me','by you',''],
 ['10:15','Linked podcast outline doc (referenced, not copied)','drive','by Freddy (background)','a link, not a copy'],['10:20','Blocked 25 min focus time on my own calendar','cal','by Freddy (background)','the first free 25 min slot']];
const doneRows = (rows) => rows.map(r => K.it({tx:r[1],src:r[2],who:r[3],time:r[0],went:r[4]})).join('');
const defaultDone = () => sec('Done today (6)') + doneRows(DONE6);

const R = {
 err:{t:'11:05',ic:'bad',sym:'✕',cls:'fail',tx:'Couldn’t add note to Recursive deal: Lucy returned 403 (no access to ‘Recursive’)',src:'rc',who:'by Freddy (background)'},
 mail:{t:'10:52',tx:'Email sent to Priya Shah — can’t be unsent',src:'mail',who:'by you (approved)'},
 hold:{t:'10:50',tx:'Hold Thu 8 Jan 14:00–14:30 sent to Priya',src:'cal',who:'by you (approved)'},
 due:{t:'10:42',tx:'Task due date changed: “Send revised pricing”',src:'lc',who:'by Freddy (background)'},
 note:{t:'10:41',tx:'Note added to deal ‘Acme Learning — renewal 2027’',src:'lc',who:'by Freddy (background)',went:'attaching it to the renewal deal'},
 task:{t:'10:41',tx:'Task created: send revised pricing by Fri 9 Jan',src:'lc',who:'by Freddy (background)'},
 todo:{t:'10:40',tx:'Personal to-do: check Acme’s SSO question with dev',src:'me',who:'by Freddy (background)'},
 link:{t:'10:39',tx:'Contact Priya Shah linked, not copied',src:'lc',who:'by Freddy (background)'}};
const INS = {
 err:{what:[['Result','—','Nothing written. Lucy returned 403: no access to ‘Recursive’']],why:'Freddy tried to add the call summary to the Recursive deal ‘Podcast sponsors 2027’.',undo:null},
 mail:{what:[['Sent','—','To Priya Shah, “Acme renewal: recap and next steps”']],why:'You approved the draft at 10:52 (a send is always your call).',undo:'Sent mail can’t be recalled. You can send a correction instead.'},
 due:{what:[['Due','Fri 9 Jan','Mon 12 Jan']],why:'From Acme call transcript at 10:22: “can you get it to us Monday”.',undo:'ok'}};
const dueTx = T => T.edited ? 'Task due date changed to Tue 13 Jan (edited by you)' : R.due.tx;
const ledgerRow = (k, T, ui) => {
  const r = R[k], rowGo = {due:1,mail:6,err:7}[k];
  if (k === 'due' && T.undone) return K.it({ic:'',sym:'↶',cls:'undone',tx:r.tx,src:r.src,who:r.who,time:r.t,extra:`<div style="margin-top:5px;font-size:12px"><b>Undone · restored Fri 9 Jan</b> ${K.btn('Redo',go(5),'sm hot')}</div>`});
  if (k === 'err') return K.it({ic:r.ic,sym:r.sym,cls:r.cls,tx:ui.retried?'Retry failed again: Lucy still returns 403 (no access to ‘Recursive’)':r.tx,src:r.src,who:r.who,time:r.t,go:go(7),extra:`<div class="btns" style="margin-top:6px">${K.btn('Retry','data-tog="retried"','sm')}</div>`});
  const hotRow = (k==='due' && T.ledgerHot==='due') || (k==='mail' && T.ledgerHot==='mail');
  return K.it({ic:r.ic||'ok',sym:r.sym||'✓',cls:r.cls||'',tx:k==='due'?dueTx(T):r.tx,src:r.src,who:r.who,time:r.t,went:r.went||'',go:rowGo?go(rowGo):'',hot:hotRow});
};
const inspector = (ui, T) => {
  const k = T.sel || 'due', r = R[k], d = INS[k] || {what:[['Result','—','Done']],why:'Done by Freddy.',undo:'ok'}, ed = !!T.edited;
  const what = d.what.map(w => `<span class="mut">${w[0]}</span><span>${w[1]!=='—'?`<s>${w[1]}</s> → `:''}<ins>${ed&&w[0]==='Due'?'Tue 13 Jan':w[2]}</ins></span>`).join('');
  let act;
  if (k === 'err') act = bar(K.btn('Retry','data-tog="retried"','p sm'),K.btn('Open in Lucy ↗','','sm'),K.btn('Dismiss','','sm')) + (ui.retried?'<div class="note"><b>Retry failed again.</b> Lucy still returns 403. Nothing was written; this stays red until it is fixed.</div>':'');
  else if (T.edit) act = `<div class="dsec">Edit due date</div><span class="fld ed">Tue 13 Jan ▾</span>` + bar(K.btn('Save',go(3),'p sm hot'),K.btn('Cancel',go(1),'sm'));
  else if (d.undo === 'ok') act = bar(K.btn('Edit',go(2),'sm'+(T.hotEdit?' hot':'')),K.btn('Undo',go(4),'sm'+(T.hotUndo?' hot':'')));
  else act = bar(K.btn('Edit','','sm" disabled="disabled'),K.btn('Undo','','sm" disabled="disabled')) + `<div class="note"><b>Why Undo is off:</b> ${d.undo}</div>`;
  const row = K.it({ic:r.ic||'ok',sym:r.sym||'✓',cls:r.cls||'',tx:k==='due'?dueTx(T):r.tx,src:r.src,who:r.who,time:r.t});
  const related = T.related ? sec('Also in today’s ledger') + K.it({ic:R.err.ic,sym:R.err.sym,cls:R.err.cls,tx:R.err.tx,src:R.err.src,who:R.err.who,time:R.err.t,go:go(7),hot:true}) : '';
  return `${K.btn('‹ Done today',go(0),'sm')}${row}${sec(k==='err'?'What went wrong':'What changed')}<div class="diff">${what}</div>${sec('Why')}<div class="quote">${d.why}</div>${ed?`<div class="note">Edited by you at 11:08. Freddy’s value was Mon 12 Jan; written to Lucy.</div>`:''}${k==='err'?'<div class="note">Loud on purpose: this also appears in chat and stays here until fixed.</div>':''}${sec('Source of truth')}${K.badge(r.src)} <a href="#">Open in ${r.src==='mail'?'Gmail':r.src==='cal'?'Calendar':'Lucy'} ↗</a>${act}${related}`;
};
const ledger8 = (T,ui) => ['err','mail','hold','due','note','task','todo','link'].map(k => k==='hold' ? K.it({tx:R.hold.tx,src:'cal',who:R.hold.who,time:R.hold.t}) : ledgerRow(k, T, ui)).join('');
const ledgerView = (ui,T) => sec('Done today (8)')+ledger8(T,ui);

/* ---------- S2 bundle ---------- */
const acmeDone = (sent) => sec(sent?'Done today · Acme follow-up (5 of 5)':'Done today · Acme follow-up (3 of 5)') +
  K.it({tx:'Meeting notes added to deal ‘Acme Learning — renewal 2027’',src:'lc',who:'by Freddy (background)',time:'10:41'}) +
  K.it({tx:'Task: send revised pricing by Fri 9 Jan, owner Denis',src:'lc',who:'by Freddy (background)',time:'10:41',went:'Fri 9 Jan, two days after the call'}) +
  K.it({tx:'Personal to-do: check Acme’s SSO question with dev',src:'me',who:'by Freddy (background)',time:'10:40'}) +
  (sent ? K.it({tx:'Recap email sent to Priya Shah',src:'mail',who:'by you (approved)',time:'10:52'}) + K.it({tx:'Hold Thu 8 Jan 14:00–14:30 sent to Priya',src:'cal',who:'by you (approved)',time:'10:52'}) : '') +
  K.it({tx:'Contact Priya Shah linked, not copied',src:'lc',who:'by Freddy (background)',time:'10:39'}) + sec('Earlier today') + doneRows(DONE6.slice(0,3));
const bundleDec = ui => {
  const draft = ui.draft ? K.gmailDraft('Priya Shah &lt;priya@acmelearning.example&gt;','Acme renewal: recap and next steps','Hi Priya,\nThanks for today. Recap:\n- Revised pricing by Fri 9 Jan\n- SSO question: we are checking with our dev\n- Next call: Thu 8 Jan, 14:00\nDenis') : '';
  return `<div class="note"><b>Decision: Acme renewal follow-up.</b> Freddy did the notes, task and personal to-do (see Done today). These two go outside, so they wait for you.</div>
  ${K.it({ic:'attn',sym:'?',cls:'pend',tx:'Send recap email to Priya Shah',src:'mail',who:'a send is always your call · '+K.btn(ui.draft?'Hide draft':'Show draft','data-tog="draft"','sm'),extra:draft})}
  ${K.it({ic:'attn',sym:'?',cls:'pend',tx:'Hold Thu 8 Jan 14:00–14:30 with Priya',src:'cal',who:'inviting someone is always your call'})}
  ${bar(K.btn('Yes, do both',go(3),'p hot'),K.btn('Edit draft','','sm'),K.btn('Not now',go(1),'sm'))}`;
};
const acmeCard = btns => K.callback({status:'Decision',tone:'attn',result:'Acme call follow-up: notes, task and personal to-do are done.',decide:'Send the recap email to Priya Shah and hold Thu 8 Jan 14:00 with her?',btns});

/* ---------- S4 rules ---------- */
const rulesView = ui => `${sec('Permission rules')}<table class="mx"><tr><th></th>${COLS.map(c=>`<th>${c}</th>`).join('')}</tr>${ROWS.map((r,ri)=>`<tr><td>${K.badge(r)}</td>${COLS.map((c,ci)=>{const v=rules[ri][ci],fx=ci>=3;const jump=ri===0&&ci===2;return `<td><button class="cell ${v} ${fx?'lk':''} ${jump?'hot':''}" ${jump?'data-go="2"':fx?'':`data-cyc="${ri},${ci}"`} aria-label="${r} ${c}: ${v}">${v}</button></td>`}).join('')}</tr>`).join('')}</table>
 <div class="legend">Tap a cell to cycle Auto / Ask / Never. Add = notes, tasks, drafts, new files (Auto always has undo). Change = change existing. Send = invite, send, share, publish (always Ask, fixed). Delete = Never, Personal asks. Try Lucy · LiveCase › Change: it is Ask, so a held approval appears in chat.</div>
 ${ui.choice==='always'?sec('Exceptions')+K.it({tx:'Deal stage · Lucy · LiveCase → Auto',src:'lc',who:'saved just now · edit or remove',ic:'ok',sym:'+'}):''}`;

/* ---------- S5 groups ---------- */
const groups = (ui, T) => {
  const scope = ui.scope || T.scope || 'All', marc = T.marc;
  const G = {
   LiveCase:[['Note added to deal ‘Acme Learning — renewal 2027’','lc','10:41',''],['Task: send revised pricing by Fri 9 Jan','lc','10:41',''],['Contact Priya Shah linked, not copied','lc','10:39','']],
   Personal:[['To-do: book dentist — mentioned at end of call','me','10:44','Personal (no project mentioned)']].concat(marc&&ui.choice==='Personal'?[['To-do: follow up with Marc about the podcast','me','11:02','your answer, saved as a rule']]:[]),
   Recursive:(T.recBase?[['Note added to blog post brief','rc','09:30',''],['Linked podcast outline doc (Drive)','drive','10:15','a link, not a copy']]:[]).concat(marc&&ui.choice!=='Personal'?[['Task: follow up with Marc about the podcast','rc','11:02','your answer, saved as a rule']]:[])};
  return ['LiveCase','Personal','Recursive'].filter(g => scope==='All'||scope===g).map(g => G[g].length ? sec(`Filed to ${g} · ${G[g].length}`)+G[g].map(r=>K.it({tx:r[0],src:r[1],who:'by Freddy (background)',time:r[2],went:r[3]})).join('') : sec(`Filed to ${g}`)+K.empty('Nothing filed here today','')).join('');
};

/* ---------- scenarios ---------- */
const SCN = [
{ name:'S1 · Idle chat', desc:'A normal Recursive thread. Chat stays clean; Desk is one click away and always opens on Done today.', base:PROJ, states:[
 {cap:'<b>Idle.</b> A normal thread, no cards. The Desk button is neutral: no count, no capsule, nothing asking for attention.', chat:projChat, hotOpen:true, open:false, openGo:1},
 {cap:'<b>Desk opens on Done today (6).</b> Each item has its source badge, time and who did it; where Freddy chose a default there is a quiet “Went with X · change”.', chat:projChat, open:true, tabGo:{decisions:2}, done:defaultDone},
 {cap:'<b>Decisions is empty.</b> That is the normal state: Freddy decides the rest and lists it in Done today.', chat:projChat, open:true, tab:'decisions', done:defaultDone}
]},
{ name:'S2 · Meeting follow-up', desc:'A call ends. Freddy does the safe parts itself and asks once, for the outward bits only (send + invite).', base:CHIEF, states:[
 {cap:'<b>Call just ended (10:30).</b> Freddy reads the Zoom transcript in the background. Chat is silent; the grey panel is only a wireframe annotation.', open:false,
  chat:()=>chiefChat()+K.bgNote(`Google Calendar event ${K.badge('cal')} “Acme Learning × LiveCase renewal” ended 10:30. Zoom transcript fetched (42 min). Extracting follow-ups…`)+bar(K.btn('Freddy finishes ▸',go(1),'sm hot'))},
 {cap:'<b>One chat card.</b> Notes, task and personal to-do are already done, so they are not mentioned. Only the outward bits are asked: a send and an invite. The Desk button shows a small neutral dot.', open:false, dot:true, openGo:2, openSet:'tab:done',
  chat:()=>chiefChat()+acmeCard(K.btn('Yes, do both',go(3))+K.btn('Review in Desk',go(2),'hot')+K.btn('Not now',go(0)))},
 {cap:'<b>Review in Desk.</b> The one time Desk opens on Decisions: you came from a decision card. It shows this bundle only. Done today is one tab away.', open:true, tab:'decisions', n:1, dot:true,
  chat:()=>chiefChat()+acmeCard(K.btn('Review in Desk','','sm')),
  dec:bundleDec, done:()=>acmeDone(false)},
 {cap:'<b>Approved.</b> Items are ticked in Done today and the chat card collapses to one quiet line. Decisions is empty again.', open:true, n:0,
  chat:()=>chiefChat()+`<div class="qline">${K.chip('done','ok')} Acme follow-up done · 5 steps, recap sent and hold invited</div>`,
  done:()=>acmeDone(true)}
]},
{ name:'S3 · Inspect / edit / undo', desc:'Everything Freddy did is visible, editable and (where possible) undoable. Failures stay loud.', base:CHIEF, states:[
 {cap:'<b>Done today.</b> Eight rows with times, source badges and who did it. The red row is a failure, shown loudly with Retry rather than hidden.', open:true, ledgerHot:'due', chat:chiefChat, done:ledgerView},
 {cap:'<b>Inspector.</b> Tap a row: what changed (before and after), why Freddy did it, and a link to the source of truth.', open:true, sel:'due', hotEdit:true, chat:chiefChat, done:inspector},
 {cap:'<b>Edit inline.</b> Change the value and save. The edit is written to Lucy, not to a Freddai copy.', open:true, sel:'due', edit:true, chat:chiefChat, done:inspector},
 {cap:'<b>Saved.</b> Before and after are updated and the edit is recorded as yours. Undo is available.', open:true, sel:'due', edited:true, hotUndo:true, chat:chiefChat, done:inspector},
 {cap:'<b>Undone.</b> The row shows what was restored, with Redo. The ledger keeps the history.', open:true, undone:true, chat:chiefChat, done:ledgerView},
 {cap:'<b>Redone.</b> Your edit is back. Next, the sent email row.', open:true, edited:true, ledgerHot:'mail', chat:chiefChat, done:ledgerView},
 {cap:'<b>Undo unavailable.</b> A sent email cannot be unsent, so Undo is disabled and says why. The failure row is one tap away.', open:true, sel:'mail', related:true, edited:true, chat:chiefChat, done:inspector},
 {cap:'<b>Failure stays.</b> A failed write is red, named, and also raised in chat. Retry runs it again; if it fails again it stays red. Nothing is swallowed.', open:true, sel:'err', edited:true,
  chat:()=>chiefChat()+K.callback({status:'Failed',tone:'bad',result:'Couldn’t add note to Recursive deal: Lucy returned 403 (no access to ‘Recursive’)',btns:K.btn('Open in Desk','','sm')+K.btn('Retry','data-tog="retried"','sm')}), done:inspector}
]},
{ name:'S4 · Permission rules', desc:'Rules per source and action decide what is Auto, Ask or Never. Defaults Freddy picked are listed with a way to change them.', base:CHIEF, states:[
 {cap:'<b>Desk opens on Done today.</b> One row shows a default Freddy chose: “Filed note under LiveCase · Went with sender’s company · change”. The Rules tab holds the permission matrix.', open:true, tabGo:{rules:1}, chat:chiefChat,
  done:()=>sec('Done today (7)')+K.it({tx:'Filed note under LiveCase',src:'lc',who:'by Freddy (background)',time:'11:12',went:'sender’s company'})+doneRows(DONE6)},
 {cap:'<b>Rules matrix.</b> Per source and action: Auto, Ask or Never. Reads and adding notes/tasks are Auto; send, invite, share and publish always Ask; delete is Never. Tap Lucy · LiveCase › Change.', open:true, tab:'rules', chat:chiefChat},
 {cap:'<b>Held approval.</b> Changing a deal stage is Ask, so a card appears in chat with an optional standing rule. The Desk button shows a small neutral dot.', open:false, dot:true, openGo:4, openSet:'tab:done',
  chat:()=>chiefChat()+K.perm({title:'Freddy wants to change deal stage in Lucy · LiveCase',body:'Deal ‘Acme Learning — renewal 2027’ → stage ‘Verbal yes’.',rule:'Change existing = Ask',btns:K.btn('Allow once',go(3,'data-set="once"'),'hot')+K.btn('Always allow for deal stage',go(3,'data-set="always"'),'p')+K.btn('Decline',go(3,'data-set="declined"'),'d')})},
 {cap:'<b>Result.</b> Allowed: it ran with Undo, and “always” saves a narrow rule. Declined: nothing changes. Either way it is in Done today.', open:false, hotOpen:true, openGo:4,
  chat:ui=>chiefChat()+(ui.choice==='declined'?`<div class="qline">${K.chip('declined')} You declined the deal stage change. Nothing was changed.</div>`:K.autoRan('Changed deal stage of ‘Acme Learning — renewal 2027’ to ‘Verbal yes’ '+K.badge('lc'),K.btn('Undo','','sm'))+(ui.choice==='always'?`<div class="auto">${K.chip('rule','run')} Saved: Deal stage in Lucy · LiveCase = Auto</div>`:''))},
 {cap:'<b>Went with default.</b> Where Freddy chose for you it says so, quietly, with a way to change it. A Decision is waiting in the next tab.', open:true, n:1, dot:true, tabGo:{decisions:5}, chat:chiefChat,
  done:ui=>sec('Done today (8)')+K.it({tx:'Filed note under LiveCase',src:'lc',who:'by Freddy (background)',time:'11:12',went:'sender’s company'})+(ui.choice==='declined'?'':K.it({tx:'Changed deal stage of ‘Acme Learning — renewal 2027’ to ‘Verbal yes’',src:'lc',who:'by you (allowed '+(ui.choice==='always'?'always':'once')+')',time:'11:10'}))+doneRows(DONE6.slice(2))},
 {cap:'<b>Blocked, loudly.</b> A Never action is stopped and logged, not silently skipped, and offers a way to change the rule.', open:true, tab:'decisions', n:1, dot:true, chat:chiefChat,
  dec:()=>K.it({ic:'bad',sym:'✕',cls:'fail',tx:'Blocked: delete contact ‘Old Acme lead’ — rule Never',src:'lc',who:'Lucy · LiveCase › Delete = Never',time:'11:20',extra:bar(K.btn('Change rule','data-tab="rules"','sm'),K.btn('Dismiss','','sm'))})}
]},
{ name:'S5 · Personal vs project', desc:'Scope is where an item is filed. Ambiguous items ask once and remember.', base:CHIEF, states:[
 {cap:'<b>One meeting, split by scope.</b> Work items went to Lucy · LiveCase, the dentist reminder to Personal. Scope chips filter Done today. Try Personal.', open:true, scope:'All', scopeGo:{Personal:1}, chat:chiefChat, done:groups},
 {cap:'<b>Scope chip: Personal.</b> Only Personal items remain. Close Desk to continue.', open:true, scope:'Personal', closeGo:2, chat:chiefChat, done:groups},
 {cap:'<b>Ambiguous item.</b> Freddy asks once, inline in chat: Personal or Recursive. Answering also saves a routing rule.', open:false, dot:true, openGo:3, openSet:'tab:done',
  chat:()=>chiefChat()+K.proposal({q:'Where should this go?',body:'“Follow up with Marc about the podcast” <div class="mut" style="font-size:12px;margin-top:4px">Remembered as a rule: Podcast → your answer</div>',btns:K.btn('Personal',go(3,'data-set="choice:Personal"'))+K.btn('Recursive',go(3,'data-set="choice:Recursive"'),'p hot')})},
 {cap:'<b>Filed and remembered.</b> The item landed where you chose, and the rule “Podcast → Recursive” is visible and editable in Rules. Close Desk to continue.', open:true, scope:'All', marc:true, closeGo:4, chat:chiefChat,
  done:(ui,T)=>`<div class="note">Rule saved: Podcast → ${ui.choice||'Recursive'} · <a href="#">edit in Rules</a></div>`+groups(ui,T)},
 {cap:'<b>Later, in a Recursive thread.</b> Desk is one tap away from here too.', base:PROJ, open:false, hotOpen:true, openGo:5, chat:projChat},
 {cap:'<b>Opened from a Recursive thread.</b> Desk is pre-filtered to Recursive; the filter is explicit and one tap to clear. It still opens on Done today.', base:PROJ, open:true, scope:'Recursive', marc:true, recBase:true, chat:projChat,
  filtered:ui=>`<div class="note">Filtered to Recursive (this thread’s project). ${K.btn('Show all','data-scope="All"','sm')}</div>`, done:groups}
]}
];

/* ---------- render ---------- */
function deskHtml(T) {
  const tab = ui.tab || T.tab || 'done', scope = ui.scope || T.scope || 'All';
  const fn = tab==='rules' ? () => rulesView(ui) : tab==='done' ? (T.done||defaultDone) : (T.dec||K.emptyDec);
  const sc = T.scopeGo || {};
  return `<div class="desk">${K.deskHead({scope,tab,n:T.n||0,filtered:T.filtered?T.filtered(ui):'',tabGo:T.tabGo||{},scopeGo:Object.fromEntries(Object.entries(sc).filter(([k])=>k!==scope))})}${fn(ui,T)}</div>`;
}
function render() {
  const S = SCN[si]; st = Math.max(0, Math.min(S.states.length-1, st)); const T = S.states[st];
  const B = T.base || S.base, open = !!T.open && !ui.closed;
  const openAttr = `data-go="${T.openGo!=null?T.openGo:st}" ${T.openSet?`data-set="${T.openSet}"`:''}`;
  const attr = open ? (T.closeGo!=null ? `data-go="${T.closeGo}"` : 'data-close') : T.open ? 'data-reopen' : openAttr;
  const hot = !open && !!T.hotOpen, closeHot = open && T.closeGo!=null;
  const chat = (T.chat||chiefChat)(ui), desk = open ? deskHtml(T) : '';
  const dk = {on:open, hot, dot:!!T.dot, attr};
  let html;
  const proj = B.kind === 'proj';
  const closeBtn = `<button class="x ${closeHot?'hot':''}" ${attr} style="margin-left:auto" aria-label="Close">×</button>`;
  if (dev === 'mac') {
    const main = K.macThread(proj ? `${B.proj} / Claude / <b>${B.title}</b>` : '<b>Master Chief</b>', chat);
    html = K.mac({desk:dk, main, sheet: open?desk:null, close:attr, closeHot, side: proj?B.title:'Master Chief'});
  } else if (dev === 'phone') {
    const dots = K.dots(!!ui.menu, 'data-tog="menu"', open ? 'data-close' : openAttr, !!T.dot);
    if (proj) html = K.phone({seg:'Overview', body:K.phoneOverview(), desk:dk, pages:[{top:100,title:B.title,sub:`${B.proj} · Claude`,right:dots,html:chat}].concat(open?[{top:200,title:'Desk',right:closeBtn,html:desk}]:[])});
    else html = K.phone({seg:'Master Chief', body:chat, desk:dk, pages: open?[{top:170,title:'Desk',right:closeBtn,html:desk}]:[]});
  } else {
    html = K.ipad({desk:dk, base:K.ipadGrid(), form:{head: proj?`${B.proj} / Claude / <b>${B.title}</b>`:'<b>Master Chief</b>', body:chat}, rsheet: open?desk:null, close:attr, closeHot});
  }
  $('#stage').innerHTML = `<div class="devcol" style="max-width:${dev==='phone'?420:dev==='ipad'?1048:1100}px;margin:0 auto">${K.frame(dev, html)}</div>`;
  $('#cap').innerHTML = T.cap; $('#cap').style.textAlign = 'center';
  $('#stlab').textContent = `State ${st+1} of ${S.states.length}`;
  $('#dots').innerHTML = S.states.map((_,i)=>`<i class="${i===st?'on':''}"></i>`).join('');
  $('#back').disabled = st === 0; $('#next').disabled = st === S.states.length-1;
  $('#scn').innerHTML = SCN.map((s,i)=>`<button data-s="${i}" class="${i===si?'on':''}">${s.name}</button>`).join('');
  $('#sdesc').textContent = S.desc;
  document.querySelectorAll('#devsw button').forEach(b => b.classList.toggle('on', b.dataset.d === dev));
  document.body.classList.toggle('nohot', !hotOn); $('#hotbtn').textContent = 'Hotspots: ' + (hotOn?'on':'off');
  K.fit();
}
function goTo(n, sel, set) {
  st = n;
  if (n === 0) ui = {};
  delete ui.tab; delete ui.scope; delete ui.menu; ui.closed = false;
  if (set) { if (set.startsWith('choice:')) ui.choice = set.slice(7); else if (set.startsWith('tab:')) ui.tab = set.slice(4); else if (['once','always','declined'].includes(set)) ui.choice = set; }
  render();
}
document.addEventListener('click', e => {
  const t = e.target.closest('[data-go],[data-tog],[data-scope],[data-tab],[data-close],[data-reopen],[data-cyc],[data-s],[data-d]'); if (!t) return;
  const d = t.dataset;
  if (d.go !== undefined) goTo(+d.go, d.sel, d.set);
  else if (d.tog) { ui[d.tog] = !ui[d.tog]; render(); }
  else if (d.scope) { ui.scope = d.scope; render(); }
  else if (d.tab) { ui.tab = d.tab; render(); }
  else if (d.close !== undefined) { ui.closed = true; delete ui.menu; render(); }
  else if (d.reopen !== undefined) { ui.closed = false; render(); }
  else if (d.cyc) { const [r,c] = d.cyc.split(',').map(Number); const o = ['Auto','Ask','Never']; rules[r][c] = o[(o.indexOf(rules[r][c])+1)%3]; render(); }
  else if (d.s !== undefined) { si = +d.s; st = 0; ui = {}; goTo(0); }
  else if (d.d) { dev = d.d; render(); }
});
$('#next').onclick = () => goTo(st+1); $('#back').onclick = () => goTo(st-1);
$('#hotbtn').onclick = () => { hotOn = !hotOn; render(); };
goTo(st);
