import { useEffect, useRef } from "react";
import Matter from "matter-js";

import { makeNotificationBadges, makeSourceTokens } from "./sourceTokens";

const STEP = 1000 / 60;
/** Dots per pixel of width. Doubled from .076 so the drop fills the screen. */
const DOTS_PER_PX = .152;
/** Dots spawn in four waves this far apart (ms), each with this much jitter. */
const WAVE_MS = 170, WAVE_JITTER_MS = 150;
/** The falling mass hides the screen this long after the last dot spawns (ms). */
const COVER_LAG_MS = 450;

export function SourcePit({ drain, onCovered }: { drain: boolean; onCovered?: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const startDrain = useRef<() => void>(() => {});
  const covered = useRef(onCovered);
  covered.current = onCovered;
  useEffect(() => {
    const surface = canvas.current!;
    const ctx = surface.getContext("2d")!;
    const tiles = makeSourceTokens();
    const badges = makeNotificationBadges();
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const { Bodies, Body, Composite, Engine, Sleeping } = Matter;
    const engine = Engine.create({ enableSleeping: true, positionIterations: 7 });
    engine.gravity.y = 2.35;
    let balls: { body: Matter.Body; radius: number; tile: HTMLCanvasElement; due: number }[] = [];
    let width = 0, height = 0, frame = 0, elapsed = 0, pending = 0, last = 0, next = 0;
    let draining = false, announced = false, coverAt = 0;
    function announce() { if (announced) return; announced = true; covered.current?.(); }
    let restAfter = 4800;
    function tick(time: number) {
      frame = 0;
      pending += last ? Math.min(48, time-last) : STEP;
      last = time;
      while (pending >= STEP) {
        elapsed += STEP;
        while (next < balls.length && balls[next].due <= elapsed) Composite.add(engine.world, balls[next++].body);
        Engine.update(engine, STEP);
        pending -= STEP;
      }
      if (elapsed >= coverAt) announce();
      if (!draining && elapsed >= restAfter) {
        for (const {body} of balls) Sleeping.set(body,true);
      }
      ctx.clearRect(0,0,width,height);
      for (let i=0; i<next; i++) {
        const {body,radius,tile} = balls[i];
        ctx.save();
        ctx.translate(body.position.x,body.position.y);
        // Rock with collisions while keeping the tiny source marks readable.
        if (!badges.includes(tile)) ctx.rotate(Math.sin(body.angle) * .28);
        ctx.drawImage(tile, -radius, -radius, radius * 2, radius * 2);
        ctx.restore();
      }
      if (next<balls.length || balls.some(({body})=>!body.isSleeping && body.position.y<height+50)) wake();
    }
    function wake() { if (!frame) frame=requestAnimationFrame(tick); }
    function layout() {
      cancelAnimationFrame(frame); frame=0;
      Composite.clear(engine.world,false); Engine.clear(engine);
      width=surface.clientWidth; height=surface.clientHeight;
      const pixelRatio=Math.min(devicePixelRatio,2);
      surface.width=Math.round(width*pixelRatio); surface.height=Math.round(height*pixelRatio);
      ctx.setTransform(pixelRatio,0,0,pixelRatio,0,0);
      if (!width || !height || motion.matches) { announce(); return; }
      const wall={isStatic:true, friction:.55};
      Composite.add(engine.world,[
        Bodies.rectangle(width/2,height+25,width+100,50,{...wall,label:"floor"}),
        Bodies.rectangle(-25,height/2,50,height*3,wall),
        Bodies.rectangle(width+25,height/2,50,height*3,wall),
      ]);
      let seed=9187;
      const rand=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
      balls=Array.from({length:Math.max(24,Math.round(width*DOTS_PER_PX))},(_,i)=>{
        const isBadge = i % 13 === 6;
        const tile = isBadge ? badges[Math.floor(i / 13) % badges.length] : tiles[i % tiles.length];
        const radius = isBadge ? 11 + rand() * 4 : 11 + rand() * 10;
        const body=Bodies.circle(radius+rand()*(width-2*radius),-radius-rand()*85,radius,{
          restitution:.29, friction:.36, frictionStatic:.6, frictionAir:.0015, sleepThreshold:28,
        });
        Body.setVelocity(body,{x:(rand()-.5)*2.3,y:rand()*2});
        Body.setAngularVelocity(body,(rand()-.5)*.07);
        return {body,radius,tile,due:Math.floor(rand()*4)*WAVE_MS+rand()*WAVE_JITTER_MS};
      }).sort((a,b)=>a.due-b.due);
      coverAt=balls[balls.length-1].due+COVER_LAG_MS;
      next=elapsed=last=pending=0;
      restAfter=4800;
      if(draining) releaseFloor();
      wake();
    }
    function releaseFloor() {
      draining=true;
      const floor=engine.world.bodies.find(b=>b.label==="floor");
      if(floor) Composite.remove(engine.world,floor);
      balls.forEach(({body})=>Sleeping.set(body,false));
      if(!motion.matches) wake();
    }
    function stir(e: PointerEvent) {
      if (draining || motion.matches) return;
      const rect=surface.getBoundingClientRect(), x=e.clientX-rect.left, y=e.clientY-rect.top;
      if(y<height-112) return;
      for(const {body} of balls.slice(0,next)) {
        const dx=body.position.x-x, dy=body.position.y-y, distance=Math.hypot(dx,dy);
        if(distance>52) continue;
        restAfter=elapsed+1800;
        const strength=(1-distance/53)*6;
        Sleeping.set(body,false);
        Body.setVelocity(body,{x:Math.max(-9,Math.min(9,body.velocity.x+strength*dx/Math.max(distance,1)+e.movementX*.12)),y:-strength-1});
        wake();
      }
    }
    startDrain.current=releaseFloor;
    const observer=new ResizeObserver(layout);observer.observe(surface);
    motion.addEventListener("change",layout);window.addEventListener("pointermove",stir);
    return ()=>{cancelAnimationFrame(frame);observer.disconnect();motion.removeEventListener("change",layout);window.removeEventListener("pointermove",stir);Composite.clear(engine.world,false);Engine.clear(engine);};
  },[]);
  useEffect(()=>{if(drain) startDrain.current();},[drain]);
  return <canvas className="fd-source-pit" ref={canvas} aria-hidden="true"/>;
}
