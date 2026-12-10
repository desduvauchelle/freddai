import { createRoot } from "react-dom/client";
import "@freddai/ui/styles.css";
import "../../src/workspace.css";
import "../../src/desktop/desktop.css";
import { ScheduleManager } from "../../src/desktop/ScheduleManager";
import { ResizablePanel, ResizablePanelGroup } from "@freddai/ui/components/resizable";
const empty = new URLSearchParams(location.search).get("state") === "empty";
const accounts = [{id:"a",name:"Claude",provider:"claude" as const,color:"#d99573"},{id:"b",name:"Codex",provider:"codex" as const,color:"#59b99a"}];
const schedule = {id:"seq",name:"Morning digest",project:"p",account:"a",routing:"fixed" as const,cron:"0 9 * * 1",timezone:"UTC",prompt:"Summarize open work.",enabled:true,options:{},next_due:0,
  ...(empty ? {} : {models:[{account:"a",model:"freddai-level:smart",effort:null,speed:null},{account:"b",model:"freddai-level:normal",effort:null,speed:null}]}),
  runs:[{id:"r",due:1800000000000,state:"done",session:null,reason:null,note:"Claude was at 6% left, so this ran on Codex (gpt-5)."}]};
const db = {host_capabilities:{schedule_model_sequence:true},projects:[{id:"p",name:"Project"}],accounts,schedules:[schedule]};
createRoot(document.getElementById("root")!).render(<div className="dev-app native-workspace"><header className="app-titlebar">Header</header><div className="app-body"><main className="workbench"><div className="workbench-panes has-detail"><ResizablePanelGroup orientation="horizontal"><ResizablePanel><ScheduleManager db={db} native={false} scheduleId="seq" onRefresh={async()=>{}} onSelect={()=>{}} conversation={()=> <section className="thread-detail"><div className="pane-title">Conversation navigation</div><div className="chat-surface">No runs</div></section>}/></ResizablePanel></ResizablePanelGroup></div></main></div><footer className="statusbar">Footer</footer></div>);
