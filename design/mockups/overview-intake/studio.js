const stage=document.querySelector('#stage'), news=document.querySelector('#news');
const projects=['Atlas Fieldnotes','Beacon Relay'];
const items=[
 {project:0,source:'Email',from:'Mira Vale',message:'Can we see the revised trail map?',thread:'Prepare trail-map proof',agent:'Pip'},
 {project:0,source:'Chat',from:'Kit North',message:'The west ridge needs a new legend.',thread:'Revise west ridge legend',agent:'Fern'},
 {project:1,source:'Server log',from:'Relay 04',message:'Three delayed handoffs in sector B.',thread:'Inspect sector B latency',agent:'Orbit'}
];
let picked=new Set();
const all=()=>new Set(items.map((_,i)=>i));
function focusTitle(){stage.querySelector('h1').focus({preventScroll:true});window.scrollTo(0,0)}
function overview(done=false){
 document.body.classList.remove('intake-open');
 if(!done)picked=all();
 const jobs=done?items.filter((_,i)=>picked.has(i)):[];
 stage.innerHTML=`<h1 tabindex="-1">Overview</h1><section class="hero"><div><small>External intake</small><h2>${done?'Dispatched to Campus':'Incoming cloud'}</h2><p>${done?picked.size+' mock threads opened · '+(3-picked.size)+' skipped':items.map((v,i)=>'<span class="source s'+i+'">'+v.source+' <b>1</b></span>').join('')}</p><button id="launch">${done?'Reset and replay ↺':'Launch interactive demo ↓'}</button></div><div class="field"></div></section>`;
 displayField(stage.querySelector('.field'),'idle');
 window.renderCampus(projects,jobs);
 document.querySelector('#threads').innerHTML=jobs.length?jobs.map(j=>'<p><i></i><b>'+j.thread+'</b><span>'+projects[j.project]+' · '+j.agent+'</span></p>').join(''):'<p>Nothing pinned or running.</p>';
 document.querySelector('#launch').onclick=done?()=>{overview();focusTitle()}:review;
 if(!done)stage.querySelector('.field').onclick=review;
}
function review(){
 document.body.classList.add('intake-open');
 stage.innerHTML=`<section class="review"><div class="top"><span>Freddai &nbsp; / &nbsp; External intake</span><button class="ghost" id="back">Close review ×</button></div><div class="spread"><section class="reservoir"><small>Incoming cloud</small><h1 tabindex="-1">Intake basin</h1><div class="field"></div><div class="meter"><span>Volume</span><b id="volume">03 items</b></div><div class="gauge"></div></section><div class="sheet"><small>Project review</small><h2>Suggested follow-ups</h2><p>Select the threads to send to Campus.</p>${projects.map((p,k)=>`<section class="group"><h3>${p}</h3>${items.map((v,i)=>v.project===k?`<label class="item s${i}" style="--delay:${i*.14}s"><input type="checkbox" checked value="${i}"><span><small>${v.source} · ${v.from}</small><em>“${v.message}”</em><strong>${v.thread}</strong></span></label>`:'').join('')}</section>`).join('')}<button id="approve"></button></div></div></section>`;
 displayField(stage.querySelector('.field'),'review');
 const approve=document.querySelector('#approve');
 function update(){picked=new Set([...stage.querySelectorAll('input:checked')].map(x=>Number(x.value)));approve.textContent=picked.size?'Approve '+picked.size+' mock thread'+(picked.size===1?'':'s')+' ↓':'Skip all and drain ↓'}
 stage.querySelectorAll('input').forEach(el=>el.onchange=update);update();
 document.querySelector('#back').onclick=()=>{overview();focusTitle()};
 approve.onclick=()=>{
  stage.querySelector('.review').classList.add('drain');
  stage.querySelectorAll('button,input').forEach(el=>el.disabled=true);
  phase='drain';epoch=performance.now();
  document.querySelector('#volume').textContent='Draining';
  approve.textContent='Routing to Campus…';news.textContent='Draining basin';
  setTimeout(()=>{overview(true);focusTitle();news.textContent=picked.size+' mock threads opened'},motion.matches?50:1600);
 };
 focusTitle()
}
overview();
