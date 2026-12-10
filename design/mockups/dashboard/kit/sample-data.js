(function(){
  var now = Date.now(), H = 3600e3;
  window.FREDDAI_SAMPLE = {
    projects: [
      {id:"p-app",   name:"Freddai app",  color:"#6084d6"},
      {id:"p-relay", name:"Relay service",color:"#d9714e"},
      {id:"p-lucy",  name:"Lucy Web",     color:"#3fa58a"},
      {id:"p-kit",   name:"Dormouse Kit", color:"#b07acb"}
    ],
    threads: [
      {id:"t1", projectId:"p-app",   title:"Fix the login redirect bug",        state:"needs-you"},
      {id:"t2", projectId:"p-app",   title:"Refactor dashboard campus layout",  state:"working"},
      {id:"t3", projectId:"p-relay", title:"Deploy relay to staging",           state:"needs-you"},
      {id:"t4", projectId:"p-relay", title:"Add retry backoff to push queue",   state:"working"},
      {id:"t5", projectId:"p-lucy",  title:"Draft pricing page copy",           state:"review"},
      {id:"t6", projectId:"p-lucy",  title:"Update contact form validation",    state:"done"},
      {id:"t7", projectId:"p-kit",   title:"Write release notes for 1.0.3",     state:"done"},
      {id:"t8", projectId:"p-kit",   title:"Audit icon set licensing",          state:"idle"},
      {id:"t9", projectId:"p-app",   title:"Explore dark-mode contrast issues", state:"idle"}
    ],
    schedules: [
      {id:"s1", name:"Morning inbox triage", dueAt: now + 1.5*H},
      {id:"s2", name:"Weekly digest",        dueAt: now + 26*H},
      {id:"s3", name:"Nightly backup check", dueAt: now + 9*H}
    ],
    pages: [
      {id:"pg1", title:"Snapshot",      scope:"global",    updated: now - 0.2*H},
      {id:"pg2", title:"Weekly digest", scope:"global",    updated: now - 20*H},
      {id:"pg3", title:"Relay runbook", scope:"project",   updated: now - 50*H},
      {id:"pg4", title:"Launch checklist", scope:"workspace", updated: now - 120*H}
    ]
  };
})();
