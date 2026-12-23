// Offline adapter for the same Campus renderer used by the desktop Overview.
import React from "../../../packages/app/node_modules/react";
import { createRoot } from "../../../packages/app/node_modules/react-dom/client";
import { Office7 } from "../../../packages/app/src/office7/Office7";
const root = createRoot(document.getElementById("campus")!);
window.renderCampus = (names, jobs) => {
  const now = Date.now();
  const projects = names.map((name, i) => ({id:name, name, color:["#497ac1","#b46472"][i], path:"",policy:"inherit",account:null,last:null}));
  const sessions = jobs.map(job => ({id:job.thread, title:job.thread, project:names[job.project],status:"running",updated:now, messages:[],pending:null,error:null}));
  root.render(<Office7 variant="mini" projects={projects} sessions={sessions} schedules={[]} now={now} onOpenThread={()=>{}}/>);
};
