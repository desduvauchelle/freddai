import { endDateShortcut, startedRuns, runLimitReached } from "./schedule-end";
import { DeliveryRouting, DeliveryTask, fullAccessProvider, type DeliveryData } from "./DeliveryControls";
import { ScheduleModels, MAX_SCHEDULE_MODELS } from "./ScheduleModels";
import type { Model } from "./agent-selection";
import type { ModelConfiguration } from "./model-levels";
import { X } from "lucide-react";
import { ScheduleCard, ScheduleProblemBanner } from "./ScheduleCard";
import { scheduleStatus } from "./schedule-status";
import { ScheduleEntries } from "./ScheduleEntries";
import "./ScheduleEditor.css";
import { Switch } from "@freddai/ui/components/switch";
import { resolveAccount } from "./types";
import { useState, useEffect, useRef, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@freddai/ui/components/select";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import type { Database, Schedule, ScheduleModel, ScheduleProblem, Session } from "./types";
/** Present only when the host advertises `schedule_model_sequence`; the Model section is not offered without it. */
export type ModelSequenceSupport = { native: boolean; loadModels?: (account: string, project: string) => Promise<Model[]>; modelConfiguration?: ModelConfiguration };
type ScheduleData = { host_capabilities?: { schedule_model_sequence?: boolean }; projects: {id:string;name:string;color?:string}[]; accounts: {id:string;name:string;provider:string}[]; schedules?: Schedule[]; sessions?: Session[] };
export type ScheduleCommand = (command: "save_schedule" | "schedule_action", input: Record<string, unknown>) => Promise<unknown>;
/** Create/edit fields shared by the desktop manager and the satellite schedules screen. */
export function ScheduleFields({form,update,db,progress,setError,onThreadChosen,modelSequence,sections,editor,problem}:{/** The schedule's missing agent/model: highlighted in the Model section. */problem?:ScheduleProblem|null;/** Desktop editor layout: header with Enabled, then Task / Schedule / Where it runs / Model / Access & notifications sections. */editor?:boolean;modelSequence?:ModelSequenceSupport;form:Schedule;update:(p:Partial<Schedule>)=>void;db:DeliveryData;progress:Pick<Schedule,"runs">;setError:(message:string)=>void;onThreadChosen?:(id:string)=>void;/** Groups the fields into labelled What / When / Where sections (companion form on wide screens). Default: one flat list. */sections?:boolean}) {
  const nameField = <>
    <label>Name<Input required value={form.name} onChange={e=>update({name:e.target.value})}/></label>
      {form.new_chat!==false&&<p className="capture-help">New threads use this name as their title.</p>}
  </>;
  const onModelsChange=(models:ScheduleModel[])=>{
    const account=models[0]?.account;
    update({models,...(account?{account,routing:"fixed",...(!fullAccessProvider(db,account)?{options:{...form.options,permission_mode:"ask"}}:{})}:{})});
  };
  const routing = <DeliveryRouting form={form} update={update} db={db} onThreadChosen={onThreadChosen} hideAccount={!!modelSequence&&!!form.models?.length}
        afterAccount={modelSequence&&<ScheduleModels problem={problem} project={form.project} models={form.models||[]} account={form.account} accounts={db.accounts} {...modelSequence} onChange={onModelsChange}/>}/>;
  const entries = <ScheduleEntries value={form.cron} onChange={cron=>update({cron})}/>;
  const timezone = <label>Timezone<Input required value={form.timezone} onChange={e=>update({timezone:e.target.value})}/></label>;
  const stopsSelect = <label>Stops<Select value={form.max_runs!=null?"runs":form.end_date?"date":"never"} onValueChange={value=>{
        if(value==="never") update({end_date:null,max_runs:null});
        else if(value==="runs") update({end_date:null,max_runs:startedRuns(progress)+10});
        else { try{update({end_date:form.end_date||endDateShortcut(form.timezone,"week"),max_runs:null});setError("");}catch{setError("Choose a valid timezone first.");} }
      }}><SelectTrigger aria-label="Stops"><SelectValue/></SelectTrigger><SelectContent className="dev-popup"><SelectItem value="never">No limit</SelectItem><SelectItem value="date">On a specific date</SelectItem><SelectItem value="runs">After a number of runs</SelectItem></SelectContent></Select></label>;
  const stopsDetail = <>
      {form.max_runs!=null ? <div>
        <label>Number of runs<Input type="number" min={1} max={4294967295} step={1} required aria-label="Number of runs" value={form.max_runs||""} onChange={e=>update({max_runs:e.target.value===""?0:Number(e.target.value)})}/></label>
        <p className="capture-help">{startedRuns(progress)} of {form.max_runs||"…"} runs started. Includes previous and manual runs; skipped, missed, and blocked attempts don’t count.</p>
        {progress.runs.some(r=>r.state==="uncertain"&&!r.session)&&<p className="capture-help">Unconfirmed launches after a restart reserve a run until their outcome is known.</p>}
      </div> : form.end_date&&<div className="schedule-end-date">
        <label>End by<Input type="date" required aria-label="End by" value={form.end_date} onChange={e=>update({end_date:e.target.value||null})}/></label>
        <div className="capture-controls">
          {(["week","month"] as const).map(period=><Button key={period} type="button" size="sm" variant="outline" onClick={()=>{try{update({end_date:endDateShortcut(form.timezone,period)});setError("");}catch{setError("Choose a valid timezone first.");}}}>Next {period}</Button>)}
        </div>
        <p className="capture-help">Runs through {form.end_date} in {form.timezone}, then stops automatically. Runs already started can finish.</p>
      </div>}
  </>;
  const task = <DeliveryTask form={form} update={update}/>;
  const enabled = <div className="schedule-switch-row"><label htmlFor="schedule-enabled">Enabled</label><Switch id="schedule-enabled" checked={form.enabled} onCheckedChange={checked=>update({enabled:checked})}/></div>;
  if (editor) return <>
    <header className="schedule-editor-head"><div className="schedule-editor-heading"><h3>{form.id?"Edit schedule":"New schedule"}</h3>{form.id&&form.name.trim()&&<p>{form.name}</p>}</div>{enabled}</header>
    <section className="schedule-block" data-section="task"><h3 className="schedule-block-title">What it does</h3>{nameField}<DeliveryTask part="prompt" form={form} update={update}/></section>
    <section className="schedule-block" data-section="schedule"><h3 className="schedule-block-title">Schedule</h3>{entries}<div className="schedule-pair">{timezone}{stopsSelect}</div>{stopsDetail}</section>
    <section className="schedule-block" data-section="where"><h3 className="schedule-block-title">Where it runs</h3><DeliveryRouting part="where" form={form} update={update} db={db} onThreadChosen={onThreadChosen} hideAccount={!!modelSequence&&!!form.models?.length} afterThread={<DeliveryTask part="worktree" form={form} update={update}/>}/></section>
    {problem&&!modelSequence&&<p role="alert" className="schedule-model-problem text-destructive text-sm">{problem.message}</p>}
    {modelSequence&&<section className="schedule-block" data-section="model"><ScheduleModels editor problem={problem} project={form.project} models={form.models||[]} account={form.account} accounts={db.accounts} {...modelSequence} onChange={onModelsChange}/></section>}
    <section className="schedule-block" data-section="access"><h3 className="schedule-block-title">Access &amp; notifications</h3><DeliveryRouting part="access" form={form} update={update} db={db}/></section>
  </>;
  if (sections) return <>
    <section className="schedule-section" data-section="what" aria-label="What to run"><h3 className="schedule-section-title">What to run</h3>{nameField}{task}</section>
    <section className="schedule-section" data-section="when" aria-label="When"><h3 className="schedule-section-title">When</h3>{entries}{timezone}{stopsSelect}{stopsDetail}{enabled}</section>
    <section className="schedule-section" data-section="where" aria-label="Where and how"><h3 className="schedule-section-title">Where and how</h3>{routing}</section>
  </>;
  return <>{nameField}{routing}{entries}{timezone}{stopsSelect}{stopsDetail}{task}{enabled}</>;
}
/** Throws the user-facing reason a schedule cannot be saved yet. */
export function validateSchedule(form:Schedule) {
  if (form.new_chat===false&&!form.thread) throw new Error("Choose the thread this routine should run in.");
  if (form.max_runs!=null && (!Number.isInteger(form.max_runs)||form.max_runs<1||form.max_runs>4294967295)) throw new Error("Enter a whole number of runs between 1 and 4294967295.");
  if ((form.models?.length||0)>MAX_SCHEDULE_MODELS) throw new Error(`Choose at most ${MAX_SCHEDULE_MODELS} models.`);
  if (form.models?.some(m => m.reserve_percent != null && (!Number.isInteger(m.reserve_percent) || m.reserve_percent < 0 || m.reserve_percent > 100))) throw new Error("Enter a whole remaining usage percentage from 0 to 100.");
  if (form.models?.some(m=>!m.account)) throw new Error("Choose an agent for every model.");
  if (!form.name.trim() || !form.prompt.trim()) throw new Error("Add a name and task prompt first.");
}
export function blankSchedule(db:{projects:{id:string}[];accounts:{id:string;provider:string}[]},defaults:{project?:string;account?:string}={}):Schedule {
  const project=defaults.project||db.projects[0]?.id||"";
  const account=defaults.account&&db.accounts.some(a=>a.id===defaults.account)?defaults.account:db.accounts[0]?.id||"";
  return {id:"",name:"",project,account,routing:"fixed",new_chat:true,thread:null,notifications:"important",cron:"0 9 * * 1-5",timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,prompt:"",enabled:true,options:{worktree:false,permission_mode:["codex","claude"].includes(db.accounts.find(a=>a.id===account)?.provider||"")?"bypass":"ask"},next_due:0,runs:[]};
}
export function ScheduleManager({db,native,onRefresh,onSelect,command=invoke,context,projectId,scheduleId,onDeleted,conversation,onClose,onSaved,compact=false}:{compact?:boolean;db:ScheduleData | Database;native:boolean;onRefresh:()=>Promise<void>;onSelect:(id:string)=>void;command?:ScheduleCommand;projectId?:string;scheduleId?:string;onDeleted?:()=>void;onClose?:()=>void;onSaved?:(id:string)=>void;conversation?:(props:{form:Schedule;setPrompt:(prompt:string)=>void;submit:()=>void;busy:boolean;disabled:boolean})=>ReactNode;context?:Pick<Session,"project"|"account"|"title"|"messages"|"summary">}) {
  const blank=():Schedule=>{
    const account=context?.account||("preferences" in db?resolveAccount(db,db.projects.find(p=>p.id===projectId)||db.projects[0]):db.accounts[0]?.id)||"";
    return ({id:"",name:context?.title||"",project:context?.project||projectId||db.projects[0]?.id||"",account,routing:"fixed",new_chat:true,thread:null,notifications:"important",cron:"0 9 * * 1-5",timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,prompt:(context?.messages.find(m=>m.role==="user")?.text??context?.summary?.first_user_text)||"",enabled:true,options:{worktree:false,permission_mode:["codex","claude"].includes(db.accounts.find(a=>a.id===account)?.provider||"")?"bypass":"ask"},next_due:0,runs:[]});};
  const [form,setForm]=useState<Schedule>(()=>db.schedules?.find(s=>s.id===scheduleId)||blank()),[editing,setEditing]=useState(!!context||!!scheduleId||(!!projectId&&!compact)),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  async function act(fn:()=>Promise<unknown>){setBusy(true);setError("");try{await fn();await onRefresh();}catch(e){setError(String(e).includes("Use five cron fields") && form.cron.includes("\n") ? "The background host needs its update to save multiple schedules. Let active work finish so it can update, then save again." : String(e));}finally{setBusy(false);}}
  const [deleting,setDeleting]=useState(""),[fixing,setFixing]=useState(false),[onlyProblems,setOnlyProblems]=useState(false);

  const progress = {...form,runs:db.schedules?.find(s=>s.id===form.id)?.runs||form.runs};
  const update=(p:Partial<Schedule>)=>setForm(f=>({...f,...p}));
  const pendingCreation = useRef<{ids:Set<string>;form:Schedule}|null>(null);
  useEffect(()=>{
    const pending=pendingCreation.current;
    if (!pending) return;
    const matches=(db.schedules||[]).filter(s=>!pending.ids.has(s.id)&&s.name===pending.form.name&&s.project===pending.form.project&&s.account===pending.form.account&&s.prompt===pending.form.prompt);
    if(matches.length===1){pendingCreation.current=null;setForm(matches[0]);onSaved?.(matches[0].id);}
  },[db.schedules,onSaved]);
  async function save(run = false) {
    validateSchedule(form);
    const pending = !form.id ? {ids:new Set((db.schedules||[]).map(s=>s.id)),form} : null;
    await command("save_schedule",{schedule:form});
    pendingCreation.current=pending;
    if (run && form.id) await command("schedule_action",{schedule:form.id,action:"run"});
    setEditing(false);
  }
  const confirmDelete = (id:string) => deleting===id&&<div role="alert"><p>Delete this scheduled task? Existing threads and their messages are kept. Running threads keep running.</p><Button type="button" variant="destructive" disabled={busy||!native} onClick={()=>void act(async()=>{await command("schedule_action",{schedule:id,action:"delete"});setDeleting("");if(form.id===id){setForm(blank());setEditing(false);}onDeleted?.();})}>Delete schedule</Button><Button type="button" variant="ghost" disabled={busy} onClick={()=>setDeleting("")}>Keep schedule</Button></div>;
  const STATUS_RANK={active:0,paused:1,ended:2};
  /** Active schedules first, then paused, then ended; stable within each group. */
  const shown=(db.schedules||[]).filter(s=>scheduleId?s.id===scheduleId:!projectId||s.project===projectId).map((s,i)=>({s,i})).sort((a,b)=>STATUS_RANK[scheduleStatus(a.s)]-STATUS_RANK[scheduleStatus(b.s)]||a.i-b.i).map(x=>x.s);
  const problemCount=shown.filter(s=>s.problem&&scheduleStatus(s)!=="ended").length;
  const listed=onlyProblems&&problemCount?shown.filter(s=>s.problem&&scheduleStatus(s)!=="ended"):shown;
  const projectLabel=db.projects.find(p=>p.id===projectId)?.name;
  const configuration = <div className="schedule-manager">{error&&!editing&&<p role="alert">{error}</p>}
    {(!editing||!!scheduleId)&&<>{!scheduleId&&<div className="sched-list-head"><span>{shown.length?`${shown.length} ${shown.length===1?"schedule":"schedules"}`:""}</span><Button className="sched-new" variant="outline" size="sm" onClick={()=>{setForm(blank());setFixing(false);setEditing(true);}} disabled={!db.projects.length||!db.accounts.length}>New schedule</Button></div>}
      {!shown.length&&!scheduleId&&(projectId&&projectLabel?<p className="capture-help">No scheduled tasks for {projectLabel} yet.</p>:!(db.schedules||[]).length&&<p className="capture-help">No schedules yet. Choose a project, account, and prompt. Signing out blocks runs without deleting the schedule.</p>)}
      {!scheduleId&&<ScheduleProblemBanner count={problemCount} filtered={onlyProblems} onToggle={()=>setOnlyProblems(v=>!v)}/>}
      {!!listed.length&&<div className={scheduleId?undefined:"sched-list"}>{listed.map(s=><ScheduleCard key={s.id} schedule={s} compact={compact} hideProject={!!projectId} projectName={db.projects.find(p=>p.id===s.project)?.name} projectColor={db.projects.find(p=>p.id===s.project)?.color} accountName={db.accounts.find(a=>a.id===s.account)?.name}
        busy={busy} disabled={!native} threadTitle={id=>db.sessions?.find(t=>t.id===id)?.title} onOpenThread={onSelect}
        onToggle={enable=>void act(async()=>{await command("schedule_action",{schedule:s.id,action:enable?"resume":"pause"});if(form.id===s.id)update({enabled:enable});})}
        onRun={()=>void act(()=>command("schedule_action",{schedule:s.id,action:"run"}))}
        onEdit={()=>{setForm(s);setFixing(false);setEditing(true);}} onFix={()=>{setForm(s);setFixing(true);setEditing(true);}} accountLabel={id=>db.accounts.find(a=>a.id===id)?.name} onDelete={()=>setDeleting(s.id)}>
        {!editing&&confirmDelete(s.id)}
      </ScheduleCard>)}</div>}
    </>}{editing&&<form className="schedule-editor" onSubmit={e=>{e.preventDefault();void act(()=>save());}}>
      <ScheduleFields editor problem={fixing&&form.id?form.problem:null} modelSequence={db.host_capabilities?.schedule_model_sequence?{native,modelConfiguration:"preferences" in db?db.preferences.model_configuration:undefined}:undefined} form={form} update={update} db={db as DeliveryData} progress={progress} setError={setError} onThreadChosen={id=>{if(conversation)onSelect(id);}}/>
      <div className="schedule-editor-footer">
        {error&&<p role="alert" className="schedule-editor-error">{error}</p>}
        <div className="schedule-editor-actions">
          <div className="schedule-editor-danger">{form.id&&<Button type="button" variant="ghost" className="text-destructive hover:text-destructive" disabled={busy||!native} onClick={()=>setDeleting(form.id)}>Delete…</Button>}</div>
          <Button type="button" variant="ghost" onClick={()=>setEditing(false)}>Cancel</Button><Button disabled={!native||busy||!form.account}>Save schedule</Button>
        </div>
        {form.id&&confirmDelete(form.id)}
      </div>
    </form>}
  </div>;
  if (!conversation) return configuration;
  return <div className="schedule-workspace">
    <div className="schedule-conversation">{conversation({form,setPrompt:prompt=>update({prompt}),submit:()=>void act(()=>save(true)),busy,disabled:!native||busy||runLimitReached(progress)||!form.account||!form.prompt.trim()||!form.name.trim()||(!form.id&&!editing)})}</div>
    <aside className="schedule-configuration" aria-label="Scheduled task configuration">
      <div className="pane-title"><span>Schedule configuration</span><Button className="ml-auto" variant="ghost" size="icon" aria-label="Close schedule" onClick={onClose}><X size={14}/></Button></div>
      {configuration}
    </aside>
  </div>;
}
