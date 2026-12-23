// Deterministic point-volume study. Each point stays on its surface as the field deforms.
export function createAtmosphere() {
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const sculpture = document.createElement('canvas');
sculpture.className='sculpture';
sculpture.setAttribute('aria-hidden','true');
let frame, epoch, phase='idle';
const colors=['99,230,217','141,201,255','184,165,255'];
function displayField(container, state) {
  cancelAnimationFrame(frame);
  container.append(sculpture);
  epoch=performance.now();
  phase=state;
  paint(epoch);
}
function paint(now) {
  const w=sculpture.clientWidth,h=sculpture.clientHeight;
  if (!w || !h) return;
  const density=Math.min(devicePixelRatio,2);
  if(sculpture.width!==Math.round(w*density)||sculpture.height!==Math.round(h*density)){
    sculpture.width=Math.round(w*density);sculpture.height=Math.round(h*density);
  }
  const ctx=sculpture.getContext('2d');
  ctx.setTransform(density,0,0,density,0,0);
  ctx.clearRect(0,0,w,h);
  const t=motion.matches?0:(now-epoch)/1000;
  const basin=phase!=='idle', drain=phase==='drain'?Math.min(1,t/1.5):0;
  const scale=Math.min(w/390,h/(basin?290:170));
  ctx.translate(w/2,h*(basin?.49:.5));ctx.scale(scale,scale);
  ctx.globalCompositeOperation='lighter';
  // Three swept surfaces form an atmospheric fold. Depth determines illumination.
  for(let k=0;k<3;k++){
    for(let j=0;j<48;j++){
      const v=j/47;
      ctx.beginPath();
      for(let i=0;i<=84;i++){
        const u=i/84,angle=u*Math.PI*2;
        const sway=Math.sin(angle*2+v*4+k*.68+t*.21);
        const r=(.35+.65*Math.sin(v*Math.PI*.8+.24))*(1+.18*sway);
        let x=Math.cos(angle)*145*r+20*Math.sin(v*5+k*.34);
        let y=Math.sin(angle)*38*r+(v-.5)*67+22*Math.sin(angle+v*5+t*.27)+18*Math.sin(angle*2+k*.8);
        if(basin){const enter=motion.matches?1:Math.min(1,t/1.15);y+=44*enter+Math.sin(angle)*12;x*=1-.18*enter;}
        x*=1-drain*.92;y+=drain*165;
        if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      }
      ctx.strokeStyle='rgba('+colors[k]+','+(.07+.26*Math.pow(Math.sin(v*Math.PI),4))+')';
      ctx.lineWidth=.72;ctx.stroke();
    }
  }
  if(basin && !motion.matches){
    for(let k=0;k<3;k++)for(let i=0;i<7;i++){
      const f=(t*.56+i/7+k*.26)%1;
      const x=(k-1)*72+Math.sin(i*18+k)*13*(1-f);
      const y=-147+f*176+drain*110;
      ctx.fillStyle='rgba('+colors[k]+','+Math.sin(f*Math.PI)*.75+')';
      ctx.beginPath();ctx.ellipse(x,y,1.5,2+5*f,0,0,Math.PI*2);ctx.fill();
    }
  }
  if(!motion.matches)frame=requestAnimationFrame(paint);
}
const change = ()=>{cancelAnimationFrame(frame);paint(performance.now())};
motion.addEventListener('change',change);
const observer=new ResizeObserver(()=>{if(motion.matches)paint(performance.now())});observer.observe(sculpture);

return { displayField, drain(){phase='drain';epoch=performance.now()}, dispose(){cancelAnimationFrame(frame);observer.disconnect();motion.removeEventListener('change',change);sculpture.remove()} };
}
