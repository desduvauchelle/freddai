/* Freddy Desk wireframe kit: builders return HTML strings. No deps, works offline. */
const K = {};
K.src = {lc:'Lucy · LiveCase', rc:'Lucy · Recursive', cal:'Google Calendar', drive:'Drive', mail:'Gmail', me:'Personal'};
K.badge = k => `<span class="sb sb-${k}"><i></i>${K.src[k]}</span>`;
K.chip = (t, tone='') => `<span class="chip ${tone}">${t}</span>`;
K.btn = (t, a='', c='') => `<button class="btn ${c}" ${a}>${t}</button>`;
K.u = t => `<div class="msg u">${t}</div>`;
K.a = t => `<div class="msg a">${t}</div>`;
K.dev = {mac:[1100,700], phone:[408,862], ipad:[1048,744]};

/* ----- chat cards (existing Freddai card types) ----- */
K.callback = ({status,tone,result,decide,btns,time='10:31'}) => `<div class="card ${tone==='attn'?'attn':''}">
 <div class="ch">${K.chip(status,tone)}<span class="t">${time}</span><button class="x" aria-label="Dismiss">×</button></div>
 <div class="ln"><b>RESULT</b><span>${result}</span></div>${decide?`<div class="ln"><b>DECIDE</b><span>${decide}</span></div>`:''}
 <div class="btns">${btns}</div></div>`;
K.perm = ({title,body,rule,btns}) => `<div class="card attn"><div class="ch">${K.chip('Approval needed','attn')}<span class="t">10:58</span></div>
 <div style="font-weight:600;margin-bottom:3px">${title}</div><div>${body}</div><div class="mut" style="margin-top:4px;font-size:12px">Rule: ${rule}</div><div class="btns">${btns}</div></div>`;
K.proposal = ({q,body,btns}) => `<div class="card attn q"><div class="ch">${K.chip('Question','attn')}</div>
 <div style="font-weight:600">${q}</div><div style="margin-top:3px">${body}</div><div class="btns">${btns}</div></div>`;
K.gmailDraft = (to,subj,body) => `<div class="draft"><div><b>From</b>denis@livecase.com</div><div><b>To</b>${to}</div><div><b>Subject</b>${subj}</div><div>${body}</div></div>`;
K.schedule = (t,w) => `<div class="card" style="margin:6px 0"><div class="ch">${K.chip('Schedule','run')}<span class="t">${w}</span></div><div>${t}</div></div>`;
K.autoRan = (t,undo='') => `<div class="auto">${K.chip('auto-ran','ok')} ${t} ${undo}</div>`;
K.bgNote = t => `<div class="bg"><b>Behind the scenes</b> (not shown in chat) &mdash; ${t}</div>`;

/* ----- desk pieces ----- */
K.unr = '<i class="unr" title="Unread"></i>';
K.tray = '<i class="tray"></i>';
K.chips = (scope, opts=['All','Personal','LiveCase','Recursive'], go={}) => `<div class="chips">${opts.map(o=>go[o]!=null?`<button class="${o===scope?'on':''} hot" data-go="${go[o]}">${o}</button>`:`<button class="${o===scope?'on':''}" data-scope="${o}">${o}</button>`).join('')}</div>`;
/* Tabs: Done today (default) · Decisions (count only when > 0) · Rules */
K.dtabs = (tab, n=0, go={}) => `<div class="dtabs">${[['done','Done today'],['decisions',`Decisions${n>0?` (${n})`:''}`],['rules','Rules']].map(([k,l])=>go[k]!=null?`<button class="${k===tab?'on':''} hot" data-go="${go[k]}">${l}</button>`:`<button class="${k===tab?'on':''}" data-tab="${k}">${l}</button>`).join('')}</div>`;
/* One header only: the sheet bar carries the title "Desk". Body starts with scope chips, subtitle, tabs. */
K.deskHead = ({scope='All',tab='done',n=0,filtered='',tabGo={},scopeGo={}}) => `${K.chips(scope,undefined,scopeGo)}<div class="dsub">A lens over Lucy, Google and Personal. Desk keeps no records of its own.</div>${filtered}${K.dtabs(tab,n,tabGo)}`;
K.went = x => `<div class="went">Went with ${x} · <a href="#">change</a></div>`;
K.it = ({ic='ok',sym='✓',tx,src,who='',time='',cls='',go='',hot=false,extra='',went='',tag='div'}) =>
 `<${tag} class="it ${cls} ${hot?'hot':''}" ${go} ${go?'role="button" tabindex="0"':''}><span class="ic ${ic}">${sym}</span><div class="mid"><div class="tx">${tx}</div><div class="mt">${src?K.badge(src):''}${who?`<span>${who}</span>`:''}</div>${went?K.went(went):''}${extra}</div><div class="rt">${time}</div></${tag}>`;
K.empty = (a,b) => `<div class="empty"><b>${a}</b>${b}</div>`;
K.emptyDec = () => K.empty('Nothing needs you.','Freddy decides the rest and lists it in Done today.');
/* generic desk body used in placements: opens on Done today */
K.deskGeneric = (cols=false) => {
  const done = K.it({tx:'Archived 14 newsletters',src:'mail',who:'by Freddy (background)',time:'09:12'}) +
               K.it({tx:'Filed note under LiveCase',src:'lc',who:'by Freddy (background)',time:'10:41',went:'sender’s company'}) +
               K.it({tx:'Personal to-do: renew passport',src:'me',who:'by you',time:'10:02'});
  const dec = K.it({ic:'attn',sym:'?',tx:'Send recap to Priya Shah and hold Thu 8 Jan 14:00',src:'mail',who:'decision · send + invite',cls:'pend',time:'10:31'});
  const left = `${K.deskHead({n:1})}<div class="dsec">Done today (6)</div>${done}`;
  const right = `<div class="dsec">Decisions (1)</div>${dec}<div class="dsec">Rules</div><div class="note">Reads and new notes: Auto. Send, invite, share: Ask.</div>`;
  return `<div class="desk">${cols?`<div class="cols"><div>${left}</div><div style="padding-top:2px">${right}</div></div>`:left+`<div class="mut" style="font-size:12px;padding:4px 2px">+ 3 more · Decisions (1)</div>`}</div>`;
};

/* ----- device frames ----- */
K.sidebar = (cur='Blog post: Lucy agents') => `<div class="side"><div class="r">Dashboard</div><div class="r ${cur==='Master Chief'?'on':''}">Master Chief</div><div class="r">Scout</div>
 <div class="tg"><span class="on">Projects</span><span>Recent</span></div><div class="srch">Search threads</div>
 <select class="flt" aria-label="Status filter"><option>Needs attention</option><option>Unread</option><option>Running</option><option>All threads</option></select>
 <div class="th" style="font-weight:600;color:var(--fg)">Recursive</div>
 <div class="th ${cur.startsWith('Blog')?'on':''}">Blog post: Lucy agents<small>Claude · running</small></div><div class="th unrd">Pricing page copy${K.unr}<small>Claude · finished, unread</small></div>
 <div class="th" style="font-weight:600;color:var(--fg);margin-top:6px">LiveCase</div><div class="th">Acme renewal prep</div><div class="th unrd">Onboarding emails${K.unr}</div>
 <div class="th" style="font-weight:600;color:var(--fg);margin-top:6px">Personal</div><div class="th">Trip planning</div></div>`;
K.macThread = (head, body) => `<div class="mmain"><div class="thead">${head}</div><div class="tscr">${body}</div><div class="composer"><span>Message…</span><span>↵</span></div></div>`;
/* desk: {on,hot,dot,attr}: neutral "Desk ⌘J" button, no count; dot only when a real Decision exists */
K.mac = ({desk=null, main, sheet=null, sheetW=480, close='', closeHot=false, side='Blog post: Lucy agents', right=''}) => {
  const d = desk ? `<button class="tb dsk ${desk.on?'on':''} ${desk.hot?'hot':''}" ${desk.attr||''}>Desk${desk.dot?'<i class="dotn" title="A decision is waiting"></i>':''}<kbd>⌘J</kbd></button>` : '';
  return `<div class="mac"><div class="tbar"><div class="dots"><i></i><i></i><i></i></div><span class="tb">▤</span><span class="brand">freddai</span><span class="sp"></span>
  <span class="tb">Intake</span><span class="tb">Search ⌘K</span><span class="tb">Call</span><span class="tb">Rec</span>${d}<span class="tb newt">+ New thread</span><span class="tb">Settings</span></div>
  <div class="body">${K.sidebar(side)}${sheet?main.replace('<div class="mmain"',`<div class="mmain" style="padding-right:${sheetW}px"`):main}${right}${sheet?`<aside class="msheet" style="width:${sheetW}px"><i class="grip"></i><div class="sh-h"><b class="dtitle">Desk</b><span class="mut">⌘J</span><button class="x ${closeHot?'hot':''}" ${close} aria-label="Close">×</button></div><div class="sh-b">${sheet}</div></aside>`:''}</div></div>`;
};
K.statusbar = `<div class="sb0"><span>9:41</span><span>5G ▮</span></div>`;
K.dots = (open=false, tog='', deskAttr='', dot=false) => `<span class="mwrap"><button class="x dots3" ${tog} aria-label="More">⋯</button>${open?`<div class="menu"><div class="mi" ${deskAttr} role="button">${K.tray} Desk${dot?'<i class="dotn"></i>':''}</div><div class="mi">Mark unread</div><div class="mi">Pin thread</div><div class="mi">Rename</div></div>`:''}</span>`;
/* desk: {on,hot,dot,attr}: neutral Desk button in the home bar */
K.phone = ({seg='Master Chief', segs=['Master Chief','Overview'], body, desk=null, pages=[], composer=true, nopad=false, closeHot=false}) => {
  const bar = `<div class="hb"><div class="switch">${segs.map(s=>`<span class="${s===seg?'on':''}">${s}</span>`).join('')}</div>${desk?`<button class="deskbtn ${desk.on?'on':''} ${desk.hot?'hot':''}" ${desk.attr||''} aria-label="Desk">${K.tray}Desk${desk.dot?'<i class="dotn"></i>':''}</button>`:''}</div>`;
  const pg = pages.map((p,i)=>`<div class="scrim ${i?'l2':''}"></div><div class="pg ${i?'l2':''}" style="top:${p.top}px"><div class="gr"></div><div class="ph"><div>${p.title==='Desk'?`<b class="dtitle">Desk</b>`:`<b>${p.title}</b>`}${p.sub?`<small>${p.sub}</small>`:''}</div>${p.right||''}</div><div class="pb">${p.html}</div></div>`).join('');
  return `<div class="phone">${K.statusbar}${bar}<div class="pbody ${nopad?'nopad':''}">${body}</div>${composer&&!pages.length?`<div class="pcomp"><div class="composer"><span>Message…</span><span>↵</span></div></div>`:''}${pg}</div>`;
};
K.phoneOverview = () => `<div style="font-size:26px;font-weight:700;margin:6px 0">Overview</div><div class="mut" style="font-size:13px;margin-bottom:10px">3 running · 2 scheduled</div>
 <div class="dsec">Running</div><div class="it"><span class="ic">▶</span><div class="mid"><div class="tx">Blog post: Lucy agents</div><div class="mt">Recursive · Claude</div></div></div>
 <div class="it"><span class="ic">▶</span><div class="mid"><div class="tx">Acme renewal prep</div><div class="mt">LiveCase · Claude</div></div></div>
 <div class="dsec">Pinned</div><div class="it"><span class="ic">•</span><div class="mid"><div class="tx">Onboarding emails${K.unr}</div><div class="mt">LiveCase · unread</div></div></div>`;
K.ipadGrid = () => `<div class="dgrid"><div class="pc"><b>Recursive</b><div>Blog post: Lucy agents</div><div>Pricing page copy${K.unr}</div><div>Podcast outline</div></div>
 <div class="pc"><b>LiveCase</b><div>Acme renewal prep</div><div>Onboarding emails${K.unr}</div><div>Case library cleanup</div></div><div class="pc"><b>Personal</b><div>Trip planning</div><div>Dentist</div></div>
 <div class="pc"><b>Running</b><div>2 threads</div></div><div class="pc"><b>Scheduled</b><div>Mon 07:30 inbox digest</div></div><div class="pc"><b>Pinned</b><div>Onboarding emails${K.unr}</div></div></div>`;
K.ipad = ({segs=['By project','Overview','Scout'], seg='By project', desk=null, base, form=null, rsheet=null, close='', closeHot=false}) => {
  const dk = desk ? `<button class="ipdesk ${desk.on?'on':''} ${desk.hot?'hot':''}" ${desk.attr||''} aria-label="Desk">${K.tray}Desk${desk.dot?'<i class="dotn"></i>':''}</button>` : '';
  const fm = form ? `<div class="form" style="${rsheet?'right:420px':''}"><div class="thead">${form.head}<span class="sp" style="flex:1"></span><span class="x">×</span></div><div class="tscr">${form.body}</div><div class="composer" style="margin:0 16px 14px"><span>Message…</span><span>↵</span></div></div>` : '';
  const rs = rsheet ? `<div class="scrim"></div><aside class="rsheet"><div class="sh-h"><b class="dtitle">Desk</b><button class="x ${closeHot?'hot':''}" ${close} aria-label="Close">×</button></div><div class="sh-b">${rsheet}</div></aside>` : '';
  return `<div class="ipad"><div class="ibar"><b>freddai</b><div class="switch">${segs.map(s=>`<span class="${s===seg?'on':''} ${s==='Desk'?'new':''}">${s}</span>`).join('')}</div><span class="sp"></span>${dk}<span class="btn sm">+ New</span></div>${base}${fm}${rs}</div>`;
};
document.addEventListener('click', e => { if (e.target.closest('a[href="#"]')) e.preventDefault(); });

/* ----- fit frames into available width ----- */
K.frame = (dev, html, extra='') => { const [w,h] = K.dev[dev]; return `<div class="fit" data-w="${w}" data-h="${h}" ${extra}><div class="dev">${html}</div></div>`; };
K.fit = () => document.querySelectorAll('.fit').forEach(f => {
  const w = +f.dataset.w, h = +f.dataset.h, avail = (f.parentElement.clientWidth || w);
  const s = Math.min(1, avail / w);
  f.style.width = Math.round(w*s) + 'px'; f.style.height = Math.round(h*s) + 'px';
  f.firstElementChild.style.transform = `scale(${s})`;
  f.style.margin = '0 auto';
});
window.addEventListener('resize', () => K.fit());
