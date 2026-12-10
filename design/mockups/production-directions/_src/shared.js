(function () {
  const now = Date.now(), H = 3600e3;

  const ICONS = {
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5"/><rect x="2" y="6" width="14" height="12" rx="2"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/></svg>',
    sparkles: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
    chevronRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
    expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
    inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
    layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
    activity: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    command: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/></svg>',
    arrowLeft: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>'
  };

  function createStore() {
    const state = {
      projects: [
        { id: "p-livecase", name: "LiveCase", color: "#5271E8", desc: "Product, storefront & customer support" },
        { id: "p-growth", name: "Growthinator", color: "#E06D4B", desc: "Content engine, outreach & funnels" },
        { id: "p-freddai", name: "Freddai", color: "#289E82", desc: "Desktop & mobile assistant app" },
        { id: "p-tally", name: "Tally Studio", color: "#8C63CE", desc: "Video production & brand kits" },
        { id: "p-personal", name: "Personal HQ", color: "#C98D1D", desc: "Inbox triage, schedule & notes" }
      ],
      threads: [
        {
          id: "t1", projectId: "p-livecase", state: "needs-you",
          title: "Publish updated homepage SEO schema",
          summary: "Structured data validated across all 14 product pages with zero regressions. Ready to ship?",
          updated: "12m ago", badge: "Approval",
          messages: [
            { from: "agent", text: "I audited the homepage and 13 landing pages for rich-snippet schema and generated the clean JSON-LD patch." },
            { from: "agent", text: "All automated checks pass. Want me to publish to production now?" }
          ]
        },
        {
          id: "t2", projectId: "p-livecase", state: "working",
          title: "Compress oversized hero & catalog images",
          summary: "Converting 28 PNGs to WebP — 19 done, already saved 14.2 MB.",
          updated: "Active now", badge: "Running",
          messages: [
            { from: "user", text: "Shrink the oversized non-catalog images on LiveCase." },
            { from: "agent", text: "Working through 28 assets now (19/28 complete). Page weight is down 38% so far." }
          ]
        },
        {
          id: "t3", projectId: "p-growth", state: "needs-you",
          title: "Review Q4 founder newsletter draft",
          summary: "Warm, concise tone with 3 customer stories and a single clear reply CTA.",
          updated: "24m ago", badge: "Review",
          messages: [
            { from: "agent", text: "Drafted the Q4 update using your voice notes from Tuesday. Kept it under 420 words." },
            { from: "agent", text: "Would you like to send a test to yourself or approve scheduling for Thursday 9 AM?" }
          ]
        },
        {
          id: "t4", projectId: "p-growth", state: "working",
          title: "Compare blog traffic vs. last month",
          summary: "Pulling top 15 organic posts and highlighting pages with rising impressions.",
          updated: "Active now", badge: "Running",
          messages: [
            { from: "agent", text: "Analyzing search console deltas across 48 published posts. Two comparison guides jumped +44%." }
          ]
        },
        {
          id: "t5", projectId: "p-freddai", state: "working",
          title: "Polish iOS push-to-talk waveform",
          summary: "Tuning 60fps spring decay and subtle haptic tick when Master Chief starts listening.",
          updated: "Active now", badge: "Running",
          messages: [
            { from: "agent", text: "Reduced mic-to-waveform latency from 140ms to 28ms. Running visual check on iPhone." }
          ]
        },
        {
          id: "t6", projectId: "p-tally", state: "needs-you",
          title: "Pick caption style for vertical launch reel",
          summary: "Rendered two options: Clean Editorial or Bold Kinetic. Pick one to export final 9:16.",
          updated: "41m ago", badge: "Choice",
          messages: [
            { from: "agent", text: "Both caption passes are rendered and synced to the beat. Which style fits the launch post best?" }
          ]
        },
        {
          id: "t7", projectId: "p-livecase", state: "done",
          title: "Triage overnight customer bug reports",
          summary: "Sorted 7 reports: 2 quick patches merged, 5 replies drafted for support.",
          updated: "1h ago", badge: "Done",
          messages: [
            { from: "agent", text: "All 7 bug reports have been categorized and paired with reproduction steps." }
          ]
        },
        {
          id: "t8", projectId: "p-growth", state: "done",
          title: "Draft Lucy follow-up emails",
          summary: "Prepared 4 tailored follow-up drafts in Gmail waiting for your final glance.",
          updated: "2h ago", badge: "Done",
          messages: [
            { from: "agent", text: "Created 4 Gmail drafts referencing each author's recent book launch." }
          ]
        },
        {
          id: "t9", projectId: "p-freddai", state: "done",
          title: "Write plain-English release notes for v1.4",
          summary: "Turned 26 commits into 6 clear user highlights ready for TestFlight.",
          updated: "3h ago", badge: "Done",
          messages: [
            { from: "agent", text: "Release notes are saved in the Launch Checklist page." }
          ]
        },
        {
          id: "t10", projectId: "p-personal", state: "done",
          title: "Morning inbox triage & calendar brief",
          summary: "Archived 38 newsletters and flagged 2 investor replies needing a 1-line answer.",
          updated: "8:30 AM", badge: "Done",
          messages: [
            { from: "agent", text: "Inbox is clear. Your afternoon is open from 2 PM to 4:30 PM for deep work." }
          ]
        }
      ],
      schedules: [
        { id: "s1", name: "Morning inbox brief", dueAt: now + 1.5 * H },
        { id: "s2", name: "Weekly growth digest", dueAt: now + 22 * H },
        { id: "s3", name: "Nightly backup check", dueAt: now + 8 * H }
      ],
      pages: [
        {
          id: "pg1", title: "Today's Snapshot", scope: "Workspace", updated: "18m ago",
          stats: [
            { label: "Needs your call", value: "3" },
            { label: "Active teams", value: "3" },
            { label: "Completed today", value: "4" }
          ],
          bullets: [
            "LiveCase SEO schema is verified and waiting for 1-click publish.",
            "Growthinator Q4 founder newsletter is ready for your quick read.",
            "Image optimization already cut LiveCase homepage load by 38%."
          ]
        },
        {
          id: "pg2", title: "LiveCase Launch Checklist", scope: "LiveCase", updated: "2h ago",
          stats: [
            { label: "Ready", value: "8 / 10" },
            { label: "Blockers", value: "0" },
            { label: "Target", value: "Thu" }
          ],
          bullets: [
            "Homepage structured markup verified on staging.",
            "Hero WebP compression running (19 of 28 assets finished).",
            "Safari checkout verification queued next."
          ]
        },
        {
          id: "pg3", title: "Weekly Growth Digest", scope: "Growthinator", updated: "Yesterday",
          stats: [
            { label: "Organic visits", value: "+18%" },
            { label: "Drafted replies", value: "4" },
            { label: "Open rate", value: "54%" }
          ],
          bullets: [
            "Comparison guides drove 62% of new trial signups this week.",
            "Lucy outreach batch ready for Thursday morning send."
          ]
        }
      ],
      conversations: [
        {
          id: "m1", role: "chief", time: "Just now",
          text: "Morning Denis — 3 teams are moving smoothly right now, and 3 quick decisions are ready whenever you have a minute."
        },
        {
          id: "m2", role: "user", time: "14m ago",
          text: "Have LiveCase shrink the oversized hero images and verify the SEO markup."
        },
        {
          id: "m3", role: "chief", time: "14m ago",
          text: "On it. Dispatched two specialists in LiveCase — SEO markup is already waiting for your approval, and image compression is 68% done.",
          linkedThreadIds: ["t1", "t2"]
        }
      ],
      suggestions: [
        { label: "Verify Safari checkout on LiveCase", text: "Ask LiveCase to verify the checkout flow on Safari", projectId: "p-livecase" },
        { label: "Draft Growthinator partner follow-up", text: "Have Growthinator draft a partner follow-up email for this week", projectId: "p-growth" },
        { label: "Refresh Today's Snapshot", text: "Update Today's Snapshot with everything finished since noon", projectId: "p-freddai" },
        { label: "Check Tally Studio reel export", text: "Ask Tally Studio to prep a 15-second teaser cut for social", projectId: "p-tally" }
      ],
      quotas: [
        { name: "Smart Routing", detail: "Auto · Fast + Deep", pct: 92, tone: "ok" },
        { name: "Claude", detail: "86% remaining · resets in 5d", pct: 86, tone: "ok" },
        { name: "Codex", detail: "88% remaining · resets in 12h", pct: 88, tone: "ok" },
        { name: "Copilot", detail: "99% remaining · monthly", pct: 99, tone: "ok" }
      ],
      selectedProject: null,
      activePanel: null, // { kind: 'thread'|'project'|'page', id }
      listening: false,
      lastDispatchedId: null
    };

    const listeners = new Set();
    let seq = 100;
    let voiceTimer = null;

    function notify() {
      listeners.forEach((fn) => fn(state));
    }

    function guessProject(text) {
      const s = text.toLowerCase();
      if (s.includes("growth") || s.includes("email") || s.includes("newsletter") || s.includes("blog") || s.includes("outreach") || s.includes("partner")) return "p-growth";
      if (s.includes("tally") || s.includes("video") || s.includes("reel") || s.includes("caption") || s.includes("teaser")) return "p-tally";
      if (s.includes("personal") || s.includes("inbox") || s.includes("calendar") || s.includes("schedule")) return "p-personal";
      if (s.includes("freddai") || s.includes("snapshot") || s.includes("ios") || s.includes("voice") || s.includes("dashboard")) return "p-freddai";
      return "p-livecase";
    }

    function dispatchCommand(rawText, forcedProjectId) {
      const text = (rawText || "").trim();
      if (!text) return null;
      const projectId = forcedProjectId || guessProject(text);
      const proj = state.projects.find((p) => p.id === projectId) || state.projects[0];
      const id = "t-live-" + (++seq);
      const shortTitle = text.length > 52 ? text.slice(0, 49) + "…" : text;

      state.conversations.push({ id: "u-" + seq, role: "user", time: "Just now", text });
      const newThread = {
        id,
        projectId: proj.id,
        state: "starting",
        title: shortTitle,
        summary: "Spinning up specialist in " + proj.name + "…",
        updated: "Just now",
        badge: "Starting",
        isNew: true,
        messages: [
          { from: "user", text },
          { from: "agent", text: "Got the handoff from Master Chief. Reviewing " + proj.name + " context now." }
        ]
      };
      state.threads.unshift(newThread);
      state.lastDispatchedId = id;
      state.conversations.push({
        id: "c-" + seq,
        role: "chief",
        time: "Just now",
        text: "Sent to " + proj.name + ". Watch the new agent head to a desk in the office — I'll ping you the moment it's ready.",
        linkedThreadIds: [id]
      });
      notify();

      setTimeout(() => {
        const t = state.threads.find((x) => x.id === id);
        if (!t || t.state !== "starting") return;
        t.state = "working";
        t.badge = "Running";
        t.summary = "In progress inside " + proj.name + " — running checks and preparing a clean summary.";
        t.messages.push({ from: "agent", text: "Working through the steps now. Almost ready for your sign-off." });
        notify();
      }, 1400);

      setTimeout(() => {
        const t = state.threads.find((x) => x.id === id);
        if (!t || t.state !== "working") return;
        t.state = "needs-you";
        t.badge = "Approval";
        t.updated = "Ready now";
        t.summary = "Finished first pass in " + proj.name + ". Ready for your 1-click sign-off.";
        t.messages.push({ from: "agent", text: "Done! Everything looks clean. Approve when you're ready to wrap this up." });
        notify();
      }, 5200);

      return newThread;
    }

    function toggleVoice(onTranscript) {
      if (state.listening) {
        clearTimeout(voiceTimer);
        state.listening = false;
        notify();
        return;
      }
      state.listening = true;
      notify();
      const sample = state.suggestions[seq % state.suggestions.length];
      voiceTimer = setTimeout(() => {
        state.listening = false;
        const created = dispatchCommand(sample.text, sample.projectId);
        if (onTranscript) onTranscript(sample.text, created);
      }, 1900);
    }

    function resolveThread(id, nextState) {
      const t = state.threads.find((x) => x.id === id);
      if (!t) return;
      t.state = nextState;
      t.badge = nextState === "done" ? "Done" : "Snoozed";
      t.updated = nextState === "done" ? "Just finished" : "Snoozed";
      if (nextState === "done") {
        t.summary = "Approved by you — agent is walking the completed report back to HQ.";
      }
      notify();
    }

    function addReply(threadId, text) {
      const t = state.threads.find((x) => x.id === threadId);
      if (!t || !text.trim()) return;
      t.messages.push({ from: "user", text: text.trim() });
      t.state = "working";
      t.badge = "Running";
      t.updated = "Active now";
      notify();
      setTimeout(() => {
        t.messages.push({ from: "agent", text: "Understood — applying your note now and updating the draft." });
        notify();
      }, 900);
    }

    function getCounts() {
      let needs = 0, working = 0, done = 0;
      for (const t of state.threads) {
        if (t.state === "needs-you") needs++;
        else if (t.state === "working" || t.state === "starting") working++;
        else if (t.state === "done") done++;
      }
      return { needs, working, done, total: state.threads.length };
    }

    function getProject(id) {
      return state.projects.find((p) => p.id === id) || state.projects[0];
    }

    return {
      state,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      dispatchCommand,
      toggleVoice,
      resolveThread,
      addReply,
      getCounts,
      getProject,
      selectProject(id) { state.selectedProject = state.selectedProject === id ? null : id; notify(); },
      openPanel(kind, id) { state.activePanel = { kind, id }; notify(); },
      closePanel() { state.activePanel = null; notify(); }
    };
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function mountCampusSync(el, store, opts) {
    const campus = window.FreddaiCampus.mount(el, Object.assign({
      projects: store.state.projects,
      threads: store.state.threads,
      schedules: store.state.schedules,
      orientation: "auto",
      interactive: true,
      onOpenThread: (id) => store.openPanel("thread", id),
      onSelectProject: (id) => store.openPanel("project", id)
    }, opts || {}));

    store.subscribe((s) => {
      campus.setThreads(s.threads.map((t) => ({ id: t.id, projectId: t.projectId, title: t.title, state: t.state })));
      if (s.selectedProject) campus.focusProject(s.selectedProject);
      else campus.focusProject(null);
    });
    window.addEventListener("resize", () => campus.resize());
    return campus;
  }

  function renderSlideOver(container, store) {
    const panel = store.state.activePanel;
    if (!panel) {
      container.classList.remove("open");
      container.setAttribute("aria-hidden", "true");
      return;
    }
    container.classList.add("open");
    container.setAttribute("aria-hidden", "false");
    const body = container.querySelector(".drawer-content");
    if (panel.kind === "thread") {
      const t = store.state.threads.find((x) => x.id === panel.id);
      if (!t) return;
      const p = store.getProject(t.projectId);
      body.innerHTML = `
        <div class="drawer-head">
          <div class="drawer-kicker"><span class="pdot" style="background:${p.color}"></span>${escapeHtml(p.name)} · ${escapeHtml(t.badge)}</div>
          <button class="icon-btn" data-close-drawer aria-label="Close">${ICONS.x}</button>
        </div>
        <h2 class="drawer-title">${escapeHtml(t.title)}</h2>
        <p class="drawer-sub">${escapeHtml(t.summary)}</p>
        ${t.state === "needs-you" ? `
          <div class="drawer-action-bar">
            <button class="btn-approve" data-drawer-approve="${t.id}">${ICONS.check} Approve &amp; Complete</button>
            <button class="btn-ghost" data-drawer-snooze="${t.id}">Later</button>
          </div>` : ""}
        <div class="drawer-msgs">
          ${t.messages.map((m) => `
            <div class="dmsg ${m.from === "user" ? "dmsg-user" : "dmsg-agent"}">
              <div class="dmsg-who">${m.from === "user" ? "You" : escapeHtml(p.name) + " Agent"}</div>
              <div>${escapeHtml(m.text)}</div>
            </div>
          `).join("")}
        </div>
        <form class="drawer-form" data-reply-form="${t.id}">
          <input type="text" placeholder="Reply to this agent…" autocomplete="off" />
          <button type="submit" aria-label="Send">${ICONS.send}</button>
        </form>
      `;
    } else if (panel.kind === "project") {
      const p = store.getProject(panel.id);
      const pts = store.state.threads.filter((t) => t.projectId === p.id);
      body.innerHTML = `
        <div class="drawer-head">
          <div class="drawer-kicker"><span class="pdot" style="background:${p.color}"></span>Project Studio</div>
          <button class="icon-btn" data-close-drawer aria-label="Close">${ICONS.x}</button>
        </div>
        <h2 class="drawer-title">${escapeHtml(p.name)}</h2>
        <p class="drawer-sub">${escapeHtml(p.desc)}</p>
        <form class="drawer-form" style="margin-bottom:16px" data-project-order="${p.id}">
          <input type="text" placeholder="Give ${escapeHtml(p.name)} a new task via Master Chief…" autocomplete="off" />
          <button type="submit" aria-label="Dispatch">${ICONS.send}</button>
        </form>
        <div class="drawer-section-label">Active &amp; Recent (${pts.length})</div>
        <div class="drawer-list">
          ${pts.map((t) => `
            <button class="drawer-row" data-open-thread="${t.id}">
              <span class="st-dot st-${t.state}"></span>
              <span class="drawer-row-main">
                <strong>${escapeHtml(t.title)}</strong>
                <small>${escapeHtml(t.summary)}</small>
              </span>
              <span class="drawer-row-time">${escapeHtml(t.updated)}</span>
            </button>
          `).join("")}
        </div>
      `;
    } else if (panel.kind === "page") {
      const pg = store.state.pages.find((x) => x.id === panel.id) || store.state.pages[0];
      body.innerHTML = `
        <div class="drawer-head">
          <div class="drawer-kicker">${ICONS.file} ${escapeHtml(pg.scope)} · Updated ${escapeHtml(pg.updated)}</div>
          <button class="icon-btn" data-close-drawer aria-label="Close">${ICONS.x}</button>
        </div>
        <h2 class="drawer-title">${escapeHtml(pg.title)}</h2>
        <div class="drawer-stats">
          ${pg.stats.map((st) => `<div class="dstat"><b>${escapeHtml(st.value)}</b><span>${escapeHtml(st.label)}</span></div>`).join("")}
        </div>
        <div class="drawer-section-label">Highlights</div>
        <ul class="drawer-bullets">
          ${pg.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}
        </ul>
      `;
    }

    body.querySelector("[data-close-drawer]")?.addEventListener("click", () => store.closePanel());
    body.querySelector("[data-drawer-approve]")?.addEventListener("click", (e) => {
      store.resolveThread(e.currentTarget.dataset.drawerApprove, "done");
      store.closePanel();
    });
    body.querySelector("[data-drawer-snooze]")?.addEventListener("click", (e) => {
      store.resolveThread(e.currentTarget.dataset.drawerSnooze, "idle");
      store.closePanel();
    });
    body.querySelectorAll("[data-open-thread]").forEach((btn) => {
      btn.addEventListener("click", () => store.openPanel("thread", btn.dataset.openThread));
    });
    body.querySelector("[data-reply-form]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = e.currentTarget.querySelector("input");
      if (inp.value.trim()) {
        store.addReply(e.currentTarget.dataset.replyForm, inp.value);
        inp.value = "";
      }
    });
    body.querySelector("[data-project-order]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = e.currentTarget.querySelector("input");
      if (inp.value.trim()) {
        store.dispatchCommand(inp.value, e.currentTarget.dataset.projectOrder);
        store.closePanel();
      }
    });
  }

  window.FREDDAI_DEMO = { ICONS, createStore, escapeHtml, mountCampusSync, renderSlideOver };
})();
