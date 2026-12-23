/* Rich demo data for the v3 dashboard mockups (06-briefing, 07-narrated, 08-upnext).
   Project names, thread titles, page and schedule names are Denis's real Freddai ones (titles only).
   States, steps, questions and numbers are illustrative so the demo looks like a busy real day.
   Shape is a superset of window.FREDDAI_SAMPLE, so kit code that reads FREDDAI_SAMPLE keeps working. */
(function(){
  var now = Date.now(), M = 60e3, H = 3600e3;
  var D = {
    projects: [
      {id:"p-freddai",  name:"freddai",          color:"#fb923c", workspace:"Products"},
      {id:"p-engine",   name:"recursive-engine", color:"#8ec6a2", workspace:"Recursive"},
      {id:"p-lc",       name:"LC - Agent",       color:"#a78bfa", workspace:"LiveCase"},
      {id:"p-sales",    name:"recursive-sales",  color:"#e89cbd", workspace:"Recursive"},
      {id:"p-tally",    name:"tally-studio",     color:"#77b9df", workspace:"Products"},
      {id:"p-lcserver", name:"livecaseplus-server", color:"#0042aa", workspace:"LiveCase"},
      {id:"p-youtube",  name:"My YouTube",       color:"#60a5fa", workspace:"Personal"}
    ],
    threads: [
      // needs you (each has a question; options = answer chips when it is a choice)
      {id:"t-n1", projectId:"p-sales", title:"LinkedIn like post — lead sourcing", state:"needs-you",
       since: now - 22*M, question:"Found 14 people who liked the post. Add the 9 that match the ICP to Lucy?",
       options:["Add 9", "Show me first"]},
      {id:"t-n2", projectId:"p-engine", title:"Nurture flow plain-text line breaks and skip wait", state:"needs-you",
       since: now - 48*M, question:"Fix is ready. Ship it to production now or wait for tonight's deploy?",
       options:["Ship now", "Tonight"]},
      {id:"t-n3", projectId:"p-freddai", title:"Board data storage and persistence", state:"needs-you",
       since: now - 2.1*H, question:"Migration touches 3 boards' saved data. OK to run it?",
       options:["Run it", "Not yet"]},
      {id:"t-n4", projectId:"p-tally", title:"Preview not loading on iOS and iPad", state:"needs-you",
       since: now - 5*H, question:"Can you open the preview on your iPad and tell me if it plays?", options:[]},
      // working (steps rotate every 2-3 s; startedAt drives the elapsed time)
      {id:"t-w1", projectId:"p-freddai", title:"LiveCase and Recursive dashboard widgets", state:"working",
       startedAt: now - 14*M, steps:["Reading board kit…","Laying out the funnel widget…","Checking dark mode…","Running vitest (38/52)…"]},
      {id:"t-w2", projectId:"p-engine", title:"SEO 100%", state:"working",
       startedAt: now - 37*M, steps:["Crawling 64 pages…","Fixing missing meta descriptions…","Adding schema.org to blog posts…","Re-running Lighthouse…"]},
      {id:"t-w3", projectId:"p-lc", title:"Daily LiveCase Author Discovery", state:"working",
       startedAt: now - 6*M, steps:["Searching new case publications…","Found 11 authors, checking Lucy for duplicates…","Scoring against ICP…"]},
      {id:"t-w4", projectId:"p-youtube", title:"YouTube transcript for dashboard design", state:"working",
       startedAt: now - 3*M, steps:["Downloading captions…","Cleaning transcript…","Pulling out design principles…"]},
      {id:"t-w5", projectId:"p-lcserver", title:"Excel limitation Word file request", state:"working",
       startedAt: now - 19*M, steps:["Reading export code…","Adding .docx export…","Testing with a 40-page case…"]},
      // review
      {id:"t-r1", projectId:"p-lc", title:"Sales funnel and content generation plan", state:"review", since: now - 1.5*H},
      // done today (feeds "since you left")
      {id:"t-d1", projectId:"p-sales", title:"RS - Client accesibility", state:"done", doneAt: now - 1.2*H},
      {id:"t-d2", projectId:"p-freddai", title:"Master Chief header redesign", state:"done", doneAt: now - 2.4*H},
      {id:"t-d3", projectId:"p-engine", title:"Hybrid inbound SEO GEO review", state:"done", doneAt: now - 2.0*H},
      {id:"t-d4", projectId:"p-freddai", title:"Project card kebab menu scheduled tasks", state:"done", doneAt: now - 2.2*H},
      {id:"t-d5", projectId:"p-sales", title:"Recursive Solutions LinkedIn Engagement Lead Pilot", state:"done", doneAt: now - 2.3*H},
      {id:"t-d6", projectId:"p-engine", title:"Growth engine pet tricks", state:"done", doneAt: now - 0.6*H},
      // idle / older
      {id:"t-i1", projectId:"p-tally", title:"Tally iPhone agent composer", state:"idle"},
      {id:"t-i2", projectId:"p-lc", title:"Blog post performance in search and AI", state:"idle"},
      {id:"t-i3", projectId:"p-youtube", title:"Virtual Workspace Design Inspirations", state:"idle"}
    ],
    schedules: [
      {id:"s1", name:"Daily LiveCase Author Discovery", projectId:"p-lc",    dueAt: now + 15.5*H},
      {id:"s2", name:"LinkedIn like post — lead sourcing", projectId:"p-sales", dueAt: now + 2*H},
      {id:"s3", name:"Weekly LinkedIn format watch",   projectId:"p-freddai", dueAt: now + 40*H},
      {id:"s4", name:"Weekly dashboard email to team", projectId:"p-sales",  dueAt: now + 64*H}
    ],
    pages: [
      {id:"pg-livecase",  title:"LiveCase",     scope:"global",  updated: now - 0.3*H,
       blurb:"Funnel health, who to follow up with, what to focus on next",
       stats:[["New authors","11"],["Follow-ups due","6"],["Trials active","23"]],
       list:["6 authors waiting on a first reply","Blog: 'Teaching with live cases' up 40% in AI search","Trial → paid this week: 3"]},
      {id:"pg-recursive", title:"Recursive",    scope:"global",  updated: now - 2.6*H,
       blurb:"Recursive at a glance: funnel, follow-ups, next focus",
       stats:[["Leads this week","27"],["Replies","8"],["Calls booked","3"]],
       list:["2 proposals waiting on a reply","LinkedIn pilot: 14 new engaged leads","SEO score 94 → 100 in progress"]},
      {id:"pg-focus",     title:"Focus",        scope:"global",  updated: now - 4.5*H,
       blurb:"Here's where today would be productive",
       stats:[["Deep work","2 blocks"],["Meetings","1"],["Open asks","4"]],
       list:["Ship the dashboard redesign","Reply to 2 warm leads","Record the AI Juicing intro"]},
      {id:"pg-recap",     title:"Weekly Recap", scope:"project", projectId:"p-engine", updated: now - 22*H,
       blurb:"What recursive-engine shipped this week",
       stats:[["Threads done","31"],["Deploys","4"],["Bugs fixed","9"]],
       list:["Nurture flow fixes","Hybrid SEO/GEO review shipped","David's LinkedIn pattern added to Lucy"]}
    ],
    // "Since you left" line inputs
    away: {leftAt: now - 2.5*H, finished:4, pagesUpdated:["LiveCase"], newAsks:2},
    // The key-moment scenario (replaces the old Relay example)
    keyMoment: {
      request: "Ask the LiveCase agent to draft follow-ups for this week's new authors",
      ack: "On it. Sending that to LC - Agent.",
      thread: {id:"t-new", projectId:"p-lc", title:"Follow-ups for this week's new authors"},
      steps: ["Starting…","Pulling 11 new authors from Lucy…","Reading their recent cases…","Drafting 6 short follow-ups…"],
      question: "6 drafts are ready. Send them now or schedule for Monday 9am?",
      options: ["Send now","Monday 9am"]
    }
  };
  window.FREDDAI_DEMO = D;
  window.FREDDAI_SAMPLE = D; // kit compatibility
})();
