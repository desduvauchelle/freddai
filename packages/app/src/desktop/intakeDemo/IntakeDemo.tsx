import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Checkbox } from "@freddai/ui/components/checkbox";
import { Card } from "@freddai/ui/components/card";
import { Input } from "@freddai/ui/components/input";
import { Cloud, Mail, MessageCircle, Phone, Terminal, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";

import { SourcePit } from "./SourcePit";
import "./intake.css";

const items = [
  { source: "Email · Mira Vale", note: "Can we see the revised trail map?", project: "Atlas Fieldnotes", task: "Prepare trail-map proof", agent: "Pip" },
  { source: "Chat · Kit North", note: "The west ridge needs a new legend.", project: "Atlas Fieldnotes", task: "Revise west ridge legend", agent: "Fern" },
  { source: "Server log · Relay 04", note: "Three delayed handoffs in sector B.", project: "Beacon Relay", task: "Inspect sector B latency", agent: "Orbit" },
  { source: "Email · Jun at Summit", note: "Have ten minutes for a demo this week?", project: "", task: "Summit demo invitation", agent: "" },
  { source: "Email · Field Journal", note: "Your weekly roundup of field research.", project: "", task: "Field Journal weekly digest", agent: "" },
  { source: "Email · Studio Dispatch", note: "December product news and updates.", project: "", task: "Studio Dispatch newsletter", agent: "" },
  { source: "Call · Meeting notes", note: "Mira asked for a revised route before Friday’s field visit.", project: "Atlas Fieldnotes", task: "Share the revised route with Mira", agent: "Pip" },
];

const buckets = ["Cold outreach", "Newsletters", "Follow-ups", "Unsorted"];
const seedBuckets = [2,2,2,0,1,1,2];
const sources = ["Email","Chat","Server log","Calls & notes"];
const kinds = [0,1,2,0,0,0,3];
const icons = [Mail, MessageCircle, Terminal, Phone];
const tones = ["#aa6700", "#198474", "#d44367", "#8560cd"];

export function IntakeDemo({ goHome }: { goHome: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [step, setStep] = useState<"closed" | "enter" | "review" | "drain" | "sent">("closed");
  const [selected, select] = useState(items.map(() => true));
  const [titles, edit] = useState(items.map(item => item.task));
  const [groups, regroup] = useState(seedBuckets);
  const [filter, setFilter] = useState("All");
  const [done, complete] = useState<number[]>([]);
  const [busy, setBusy] = useState<number[]>([]);
  const [phase, setPhase] = useState("");
  const [drag, setDrag] = useState<number | null>(null);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  function cancelTimers() { timers.current.forEach(clearTimeout); timers.current = []; }
  function approve(ids: number[], bucket: number) {
    if (!ids.length || busy.length) return;
    setBusy(ids);
    setPhase(["Archiving…","Unsubscribing…","Opening mock thread…"][bucket]);
    if (bucket === 1) timers.current.push(window.setTimeout(() => setPhase("Unsubscribed · Archiving…"), 800));
    timers.current.push(window.setTimeout(() => {
      const result = [...done, ...ids];
      complete(result); setBusy([]); setPhase("");
      if (result.length === items.length) setStep("drain");
    }, bucket === 1 ? 1700 : 850));
  }
  function move(id: number, destination: number) {
    regroup(values => values.map((v,i) => i === id ? destination : v));
    setDrag(null);
  }

  useEffect(() => {
    if (step !== "enter" && step !== "drain") {
      heading.current?.focus();
      return;
    }
    const next = step === "enter" ? "review" : "sent";
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setStep(next);
      return;
    }
    const timer = window.setTimeout(() => setStep(next), step === "enter" ? 2500 : 850);
    return () => window.clearTimeout(timer);
  }, [step]);

  function reset() {
    cancelTimers(); regroup(seedBuckets); complete([]); setBusy([]); setPhase(""); setFilter("All"); setDrag(null);
    select(items.map(() => true));
    edit(items.map(item => item.task));
    setStep("enter");
  }
  const transitioning = step === "enter" || step === "drain";
  return <>
    <Button variant="ghost" size="sm" onClick={() => { goHome(); reset(); dialog.current?.showModal(); }}>
      <Cloud size={16}/> Intake demo
    </Button>
    {createPortal(<dialog ref={dialog} className="fd-intake" data-phase={step} aria-label="External intake demo" onClose={() => { cancelTimers(); setStep("closed"); }}>
      <div className="fd-intake-toolbar"><div><Cloud size={16}/> External intake <span>Mock demo</span></div>
        <Button variant="ghost" size="sm" onClick={() => dialog.current?.close()}><X/> Close</Button>
      </div>
      {step !== "closed" && step !== "sent" && <SourcePit drain={step === "drain"}/>}
      {step !== "closed" && <main className="fd-intake-scroll" inert={transitioning}>
        <div className="fd-intake-work">
        <h1 ref={heading} tabIndex={-1}>{step !== "sent" ? "Review incoming items" : "Review complete"}</h1>
        {step !== "sent" ? <>
          <p>{items.length - done.length} left to review · {done.length} handled</p>
          <div className="fd-filters" role="group" aria-label="Filter by source">{["All",...sources].map(f => <Button key={f} size="sm" disabled={busy.length>0} variant={filter===f?"secondary":"ghost"} aria-pressed={filter===f} onClick={()=>setFilter(f)}>{f}</Button>)}</div>
          {buckets.map((bucket,k)=>{
            const ids=items.map((_,i)=>i).filter(i=>groups[i]===k && !done.includes(i) && (filter==="All" || sources[kinds[i]]===filter));
            const chosen=ids.filter(i=>selected[i]);
            if (!ids.length && drag===null) return null;
            return <section key={bucket} onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();if(drag!==null)move(drag,k);}}>
              <div className="fd-bucket-head"><h2>{bucket} · {ids.length}</h2>{k<3 && <Button size="sm" variant="outline" disabled={!chosen.length || !!busy.length || (k===2 && chosen.some(i=>!titles[i].trim()))} onClick={()=>approve(chosen,k)}>{["Archive","Unsubscribe & archive","Start threads"][k]} ({chosen.length})</Button>}</div>
              <Card className="gap-0 py-0">{ids.length===0 && <p className="fd-drop">Drop here</p>}{ids.map(i=>{
                const item=items[i], Icon=icons[kinds[i]];
                return <div className="fd-intake-row" key={i} draggable={!busy.length} onDragStart={e=>{e.dataTransfer.setData("text/plain",String(i));setDrag(i)}} onDragEnd={()=>setDrag(null)}>
                  <Checkbox disabled={!!busy.length} aria-label={`Include ${item.task}`} checked={selected[i]} onCheckedChange={v=>select(values=>values.map((old,j)=>i===j?v===true:old))}/>
                  <div><b className="fd-source-label"><Icon size={15} color={tones[kinds[i]]}/>{item.source}</b><p>{item.note}</p>
                    {k===2 && <label>{item.project || "Inbox"} · Suggested thread<Input disabled={!!busy.length} value={titles[i]} onChange={e=>edit(values=>values.map((old,j)=>i===j?e.target.value:old))}/></label>}</div>
                  {busy.includes(i)?<b role="status">{phase}</b>:<label>Move to bucket<select disabled={!!busy.length} value={k} onChange={e=>move(i,Number(e.target.value))}>{buckets.map((name,j)=><option key={name} value={j}>{name}</option>)}</select></label>}
                </div>})}</Card>
            </section>
          })}
          <div className="fd-intake-actions"><Button disabled={!!busy.length} variant="outline" onClick={()=>setStep("drain")}>Finish review</Button></div>
        </> : <>
          <p>{done.length} handled · {items.length-done.length} left for later</p>
          <div className="fd-intake-actions"><Button variant="outline" onClick={reset}>Reset and replay</Button><Button onClick={() => dialog.current?.close()}>Return to Overview</Button></div>
        </>}
        </div>
      </main>}
    </dialog>, document.body)}
  </>;
}
