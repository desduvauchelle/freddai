(function () {
  const now = Date.now(), H = 3600e3;

  const ICONS = {
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
    pinFilled: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
    layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
    grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>',
    list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
    minimize: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="m14 10 7-7"/><path d="m3 21 7-7"/></svg>',
    maximize: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>'
  };

  function createStore() {
    const state = {
      workspaces: [
        { id: "w-livecase", name: "LiveCase", color: "#4F6DF5", bg: "#EEF2FF" },
        { id: "w-growth", name: "Growthinator", color: "#D96543", bg: "#FDF0EB" },
        { id: "w-ai", name: "AI Juicing", color: "#8B5FD6", bg: "#F4EFFC" },
        { id: "w-studio", name: "Studio", color: "#1C9374", bg: "#EAF7F3" }
      ],
      projects: [
        { id: "p-lc-server", workspaceId: "w-livecase", name: "livecaseplus-server", color: "#4F6DF5", desc: "Core API, SEO markup & media pipeline" },
        { id: "p-lc-agent", workspaceId: "w-livecase", name: "lc-agent", color: "#6882F6", desc: "Sales funnel, Lucy follow-ups & blog analytics" },
        { id: "p-lc-skills", workspaceId: "w-livecase", name: "livecase-skill-co-au", color: "#3955D4", desc: "Authoring skills & validation scripts" },
        { id: "p-rec-sales", workspaceId: "w-growth", name: "recursive-sales", color: "#D96543", desc: "Outreach sequences & conversion experiments" },
        { id: "p-rec-engine", workspaceId: "w-growth", name: "recursive-engine", color: "#E6825F", desc: "Growth automations & scraping workers" },
        { id: "p-ai-juicing", workspaceId: "w-ai", name: "ai-juicing", color: "#8B5FD6", desc: "Episode drafts & content pipeline" },
        { id: "p-freddai", workspaceId: "w-studio", name: "freddai", color: "#1C9374", desc: "Desktop + iOS companion & virtual office" },
        { id: "p-tally", workspaceId: "w-studio", name: "tally-studio", color: "#2DA888", desc: "Video reels, captions & brand exports" }
      ],
      threads: [
        {
          id: "t1", projectId: "p-lc-server", status: "working", pinned: true,
          title: "Compress oversized non-catalog images",
          progress: "Optimizing 19 of 28 assets (-14.2 MB)…",
          updated: "Now",
          messages: [
            { from: "user", text: "Compress the oversized non-catalog images on livecaseplus-server." },
            { from: "agent", text: "Running WebP conversion across 28 assets (19/28 done). Payload down 38%." }
          ]
        },
        {
          id: "t2", projectId: "p-lc-server", status: "updated", pinned: true,
          title: "LiveCase pending bug reports",
          progress: "Triaged 7 reports · 2 patches ready",
          updated: "8m",
          messages: [
            { from: "agent", text: "Grouped 7 bug reports into 2 quick patches and 5 customer replies." }
          ]
        },
        {
          id: "t3", projectId: "p-lc-server", status: "done", pinned: false,
          title: "Homepage business markup schema",
          progress: "Validated across 14 pages",
          updated: "1h",
          messages: [{ from: "agent", text: "JSON-LD schema validated with zero warnings." }]
        },
        {
          id: "t4", projectId: "p-lc-agent", status: "working", pinned: true,
          title: "Sales funnel and content generation",
          progress: "Drafting 3 customer stories…",
          updated: "Now",
          messages: [
            { from: "user", text: "Draft the Q4 sales funnel content and customer case notes." },
            { from: "agent", text: "Writing story 3 of 3 now." }
          ]
        },
        {
          id: "t5", projectId: "p-lc-agent", status: "updated", pinned: true,
          title: "Blog post performance in search",
          progress: "2 comparison guides jumped +44%",
          updated: "19m",
          messages: [{ from: "agent", text: "Comparison posts drove 62% of organic trial signups." }]
        },
        {
          id: "t6", projectId: "p-lc-agent", status: "done", pinned: false,
          title: "Lucy pending follow-up drafts",
          progress: "4 Gmail drafts saved",
          updated: "2h",
          messages: [{ from: "agent", text: "Saved 4 personalized follow-ups in Gmail drafts." }]
        },
        {
          id: "t7", projectId: "p-lc-skills", status: "done", pinned: false,
          title: "Version number for authoring skill",
          progress: "Bumped manifest & changelog",
          updated: "3h",
          messages: [{ from: "agent", text: "Updated skill manifest to 1.4.2." }]
        },
        {
          id: "t8", projectId: "p-lc-skills", status: "done", pinned: false,
          title: "README visual tree hierarchy",
          progress: "Cleaned directory docs",
          updated: "5h",
          messages: [{ from: "agent", text: "Updated visual tree section in README." }]
        },
        {
          id: "t9", projectId: "p-rec-sales", status: "working", pinned: true,
          title: "Founder outbound follow-up batch",
          progress: "Personalizing 14 of 20 notes…",
          updated: "Now",
          messages: [{ from: "agent", text: "Matching each founder's recent launch post (14/20 complete)." }]
        },
        {
          id: "t10", projectId: "p-rec-engine", status: "done", pinned: false,
          title: "Nightly enrichment queue health",
          progress: "0 stalled jobs in last 24h",
          updated: "2h",
          messages: [{ from: "agent", text: "All queues healthy and within rate limits." }]
        },
        {
          id: "t11", projectId: "p-ai-juicing", status: "updated", pinned: false,
          title: "Episode outline: Agentic workflows",
          progress: "Hook + 4 chapter beats ready",
          updated: "45m",
          messages: [{ from: "agent", text: "Drafted 4 tight chapters with live demo cues." }]
        },
        {
          id: "t12", projectId: "p-freddai", status: "working", pinned: true,
          title: "Split-screen workspace & pin flow",
          progress: "Testing Overview ↔ Project toggle…",
          updated: "Now",
          messages: [{ from: "agent", text: "Wiring workspace badges onto every project card." }]
        },
        {
          id: "t13", projectId: "p-tally", status: "done", pinned: false,
          title: "Export 9:16 launch reel captions",
          progress: "2 caption styles rendered",
          updated: "1h",
          messages: [{ from: "agent", text: "Exported Clean Editorial and Bold Kinetic cuts." }]
        }
      ],
      schedules: [
        { id: "s1", name: "Morning inbox brief", dueAt: now + 1.5 * H },
        { id: "s2", name: "Weekly growth digest", dueAt: now + 22 * H }
      ],
      pages: [
        {
          id: "pg1", title: "Today's Snapshot", scope: "All Workspaces", updated: "12m ago",
          stats: [
            { label: "Running now", value: "4" },
            { label: "Pinned follow-ups", value: "6" },
            { label: "Completed today", value: "6" }
          ],
          bullets: [
            "LiveCase (livecaseplus-server) image compression is 68% complete (-14.2 MB saved).",
            "LiveCase (lc-agent) comparison guides jumped +44% in organic clicks.",
            "Growthinator (recursive-sales) outbound personalization is 70% complete."
          ]
        }
      ],
      conversations: [
        {
          id: "m1", role: "chief", time: "22m ago",
          text: "Morning Denis. Tell me what you want kicked off — each thread drops straight into its project, and you can switch between a cross-workspace Overview or grouped Project cards."
        },
        {
          id: "m2", role: "user", time: "14m ago",
          text: "Have livecaseplus-server compress the oversized images, and ask lc-agent to build the Q4 sales funnel."
        },
        {
          id: "m3", role: "chief", time: "14m ago",
          text: "Done. Both are running inside LiveCase now and pinned so you can follow through.",
          linkedThreadIds: ["t1", "t4"]
        }
      ],
      suggestions: [
        { label: "Verify Safari checkout (livecaseplus-server)", text: "Ask livecaseplus-server to test checkout on Safari", projectId: "p-lc-server" },
        { label: "Audit top 5 leads (recursive-sales)", text: "Have recursive-sales draft notes for the top 5 leads", projectId: "p-rec-sales" },
        { label: "Draft next script (ai-juicing)", text: "Ask ai-juicing to outline Tuesday's short episode", projectId: "p-ai-juicing" },
        { label: "Check iOS voice latency (freddai)", text: "Ask freddai to measure push-to-talk start latency", projectId: "p-freddai" }
      ],
      quotas: [
        { name: "Smart Routing", detail: "Auto · Fast + Deep", pct: 92 },
        { name: "Claude", detail: "86% left · 5d", pct: 86 },
        { name: "Codex", detail: "88% left · 12h", pct: 88 },
        { name: "Copilot", detail: "99% left", pct: 99 }
      ],
      activePanel: null,
      listening: false,
      justArrivedId: null,
      officeCompact: false
    };

    const listeners = new Set();
    let seq = 300;
    let voiceTimer = null;

    function notify() { listeners.forEach((fn) => fn(state)); }

    function guessProject(text) {
      const s = text.toLowerCase();
      if (s.includes("lc-agent") || s.includes("funnel") || s.includes("lucy") || s.includes("blog")) return "p-lc-agent";
      if (s.includes("skill")) return "p-lc-skills";
      if (s.includes("recursive-sales") || s.includes("lead") || s.includes("outbound")) return "p-rec-sales";
      if (s.includes("recursive-engine") || s.includes("queue")) return "p-rec-engine";
      if (s.includes("juicing") || s.includes("episode")) return "p-ai-juicing";
      if (s.includes("tally") || s.includes("reel") || s.includes("caption")) return "p-tally";
      if (s.includes("freddai") || s.includes("ios") || s.includes("voice")) return "p-freddai";
      return "p-lc-server";
    }

    function dispatchCommand(rawText, forcedProjectId, autoPin) {
      const text = (rawText || "").trim();
      if (!text) return null;
      const projectId = forcedProjectId || guessProject(text);
      const proj = state.projects.find((p) => p.id === projectId) || state.projects[0];
      const ws = getWorkspace(proj.workspaceId);
      const id = "t-live-" + (++seq);
      const shortTitle = text.length > 50 ? text.slice(0, 47) + "…" : text;

      state.conversations.push({ id: "u-" + seq, role: "user", time: "Just now", text });
      const thread = {
        id,
        projectId: proj.id,
        status: "starting",
        pinned: autoPin !== false,
        title: shortTitle,
        progress: "Starting in " + proj.name + "…",
        updated: "Just now",
        messages: [
          { from: "user", text },
          { from: "agent", text: "Picked up from Master Chief inside " + proj.name + " (" + ws.name + ")." }
        ]
      };
      state.threads.unshift(thread);
      state.justArrivedId = id;
      state.conversations.push({
        id: "c-" + seq,
        role: "chief",
        time: "Just now",
        text: "Dropped into " + proj.name + " (" + ws.name + ") — watch it load there, pinned for follow-through.",
        linkedThreadIds: [id]
      });
      notify();

      setTimeout(() => {
        if (state.justArrivedId === id) { state.justArrivedId = null; notify(); }
      }, 2600);

      setTimeout(() => {
        const t = state.threads.find((x) => x.id === id);
        if (!t || t.status !== "starting") return;
        t.status = "working";
        t.progress = "Running checks & preparing output…";
        t.messages.push({ from: "agent", text: "Working through the steps now." });
        notify();
      }, 1200);

      setTimeout(() => {
        const t = state.threads.find((x) => x.id === id);
        if (!t || t.status !== "working") return;
        t.status = "updated";
        t.updated = "Just now";
        t.progress = "Ready — new reply in thread";
        t.messages.push({ from: "agent", text: "Finished! Here's the result whenever you want to review." });
        notify();
      }, 6200);

      return thread;
    }

    function toggleVoice() {
      if (state.listening) { clearTimeout(voiceTimer); state.listening = false; notify(); return; }
      state.listening = true;
      notify();
      const sample = state.suggestions[seq % state.suggestions.length];
      voiceTimer = setTimeout(() => {
        state.listening = false;
        dispatchCommand(sample.text, sample.projectId, true);
      }, 1600);
    }

    function togglePin(id) {
      const t = state.threads.find((x) => x.id === id);
      if (!t) return;
      t.pinned = !t.pinned;
      notify();
    }

    function addReply(threadId, text) {
      const t = state.threads.find((x) => x.id === threadId);
      if (!t || !text.trim()) return;
      t.messages.push({ from: "user", text: text.trim() });
      t.status = "working";
      t.progress = "Working on your follow-up…";
      t.updated = "Now";
      notify();
      setTimeout(() => {
        t.status = "updated";
        t.progress = "Updated with your follow-up";
        t.messages.push({ from: "agent", text: "Applied your note and refreshed the output." });
        notify();
      }, 2600);
    }

    function getProject(id) { return state.projects.find((p) => p.id === id) || state.projects[0]; }
    function getWorkspace(id) { return state.workspaces.find((w) => w.id === id) || state.workspaces[0]; }
    function getCounts() {
      let working = 0, pinned = 0, updated = 0;
      for (const t of state.threads) {
        if (t.status === "working" || t.status === "starting") working++;
        else if (t.status === "updated") updated++;
        if (t.pinned) pinned++;
      }
      return { working, pinned, updated };
    }
    function sortThreads(list) {
      const rank = (s) => (s === "starting" ? 0 : s === "working" ? 1 : s === "updated" ? 2 : 3);
      return [...list].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return rank(a.status) - rank(b.status);
      });
    }

    return {
      state,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      dispatchCommand, toggleVoice, togglePin, addReply,
      getProject, getWorkspace, getCounts, sortThreads,
      openPanel(kind, id) {
        if (kind === "thread") {
          const t = state.threads.find((x) => x.id === id);
          if (t && t.status === "updated") t.status = "done";
        }
        state.activePanel = { kind, id };
        notify();
      },
      closePanel() { state.activePanel = null; notify(); },
      toggleOfficeCompact() { state.officeCompact = !state.officeCompact; notify(); }
    };
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function toOfficeThreads(threads) {
    return threads.map((t) => ({
      id: t.id, projectId: t.projectId, title: t.title,
      state: t.status === "starting" ? "starting" : t.status === "working" ? "working" : "done"
    }));
  }

  function mountCampusSync(el, store, opts) {
    const campus = window.FreddaiCampus.mount(el, Object.assign({
      projects: store.state.projects,
      threads: toOfficeThreads(store.state.threads),
      schedules: store.state.schedules,
      orientation: "landscape",
      interactive: true,
      onOpenThread: (id) => store.openPanel("thread", id),
      onSelectProject: (id) => store.openPanel("project", id)
    }, opts || {}));

    store.subscribe((s) => {
      campus.setThreads(toOfficeThreads(s.threads));
      if (s.justArrivedId) {
        const nt = s.threads.find((x) => x.id === s.justArrivedId);
        campus.focusProject(nt ? nt.projectId : null);
      } else {
        campus.focusProject(null);
      }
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
      const ws = store.getWorkspace(p.workspaceId);
      const isLoading = t.status === "working" || t.status === "starting";
      body.innerHTML = `
        <div class="drawer-head">
          <div class="drawer-kicker">
            <span class="ws-chip" style="color:${ws.color};background:${ws.bg}">${escapeHtml(ws.name)}</span>
            <span>${escapeHtml(p.name)}</span>
            <span class="drawer-state-pill ${isLoading ? "is-loading" : ""}">
              ${isLoading ? '<span class="mini-spin"></span> Loading' : t.status === "updated" ? "Updated" : "Done"}
            </span>
          </div>
          <div style="display:flex;gap:6px">
            <button class="pin-action-btn ${t.pinned ? "pinned" : ""}" data-drawer-pin="${t.id}" type="button">
              ${t.pinned ? ICONS.pinFilled : ICONS.pin}<span>${t.pinned ? "Pinned" : "Pin"}</span>
            </button>
            <button class="icon-btn" data-close-drawer aria-label="Close">${ICONS.x}</button>
          </div>
        </div>
        <h2 class="drawer-title">${escapeHtml(t.title)}</h2>
        <p class="drawer-sub">${escapeHtml(t.progress)}</p>
        <div class="drawer-msgs">
          ${t.messages.map((m) => `
            <div class="dmsg ${m.from === "user" ? "dmsg-user" : "dmsg-agent"}">
              <div class="dmsg-who">${m.from === "user" ? "You" : escapeHtml(p.name)}</div>
              <div>${escapeHtml(m.text)}</div>
            </div>
          `).join("")}
        </div>
        <form class="drawer-form" data-reply-form="${t.id}">
          <input type="text" placeholder="Follow up in this thread…" autocomplete="off" />
          <button type="submit" aria-label="Send">${ICONS.send}</button>
        </form>
      `;
    } else if (panel.kind === "project") {
      const p = store.getProject(panel.id);
      const ws = store.getWorkspace(p.workspaceId);
      const pts = store.sortThreads(store.state.threads.filter((t) => t.projectId === p.id));
      body.innerHTML = `
        <div class="drawer-head">
          <div class="drawer-kicker">
            <span class="ws-chip" style="color:${ws.color};background:${ws.bg}">${escapeHtml(ws.name)}</span>
            <span>Project</span>
          </div>
          <button class="icon-btn" data-close-drawer aria-label="Close">${ICONS.x}</button>
        </div>
        <h2 class="drawer-title">${escapeHtml(p.name)}</h2>
        <p class="drawer-sub">${escapeHtml(p.desc)}</p>
        <form class="drawer-form" style="margin-bottom:16px" data-project-order="${p.id}">
          <input type="text" placeholder="Start a thread in ${escapeHtml(p.name)}…" autocomplete="off" />
          <button type="submit" aria-label="Send">${ICONS.send}</button>
        </form>
        <div class="drawer-section-label">Threads (${pts.length})</div>
        <div class="drawer-list">
          ${pts.map((t) => {
            const loading = t.status === "working" || t.status === "starting";
            return `
              <div class="drawer-row">
                <button class="drawer-row-btn" data-open-thread="${t.id}" type="button">
                  ${loading ? '<span class="mini-spin"></span>' : `<span class="st-dot st-${t.status}"></span>`}
                  <span class="drawer-row-main">
                    <strong>${escapeHtml(t.title)}</strong>
                    <small>${escapeHtml(t.progress)}</small>
                  </span>
                </button>
                <button class="pin-icon-btn ${t.pinned ? "pinned" : ""}" data-drawer-pin="${t.id}" type="button">
                  ${t.pinned ? ICONS.pinFilled : ICONS.pin}
                </button>
              </div>
            `;
          }).join("")}
        </div>
      `;
    } else if (panel.kind === "page") {
      const pg = store.state.pages[0];
      body.innerHTML = `
        <div class="drawer-head">
          <div class="drawer-kicker">${ICONS.file} ${escapeHtml(pg.scope)} · ${escapeHtml(pg.updated)}</div>
          <button class="icon-btn" data-close-drawer aria-label="Close">${ICONS.x}</button>
        </div>
        <h2 class="drawer-title">${escapeHtml(pg.title)}</h2>
        <div class="drawer-stats">
          ${pg.stats.map((st) => `<div class="dstat"><b>${escapeHtml(st.value)}</b><span>${escapeHtml(st.label)}</span></div>`).join("")}
        </div>
        <div class="drawer-section-label">Highlights</div>
        <ul class="drawer-bullets">${pg.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>
      `;
    }

    body.querySelector("[data-close-drawer]")?.addEventListener("click", () => store.closePanel());
    body.querySelectorAll("[data-drawer-pin]").forEach((b) => b.addEventListener("click", () => store.togglePin(b.dataset.drawerPin)));
    body.querySelectorAll("[data-open-thread]").forEach((b) => b.addEventListener("click", () => store.openPanel("thread", b.dataset.openThread)));
    body.querySelector("[data-reply-form]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = e.currentTarget.querySelector("input");
      if (inp.value.trim()) { store.addReply(e.currentTarget.dataset.replyForm, inp.value); inp.value = ""; }
    });
    body.querySelector("[data-project-order]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = e.currentTarget.querySelector("input");
      if (inp.value.trim()) { store.dispatchCommand(inp.value, e.currentTarget.dataset.projectOrder, true); store.closePanel(); }
    });
  }

  window.FREDDAI_V3 = { ICONS, createStore, escapeHtml, mountCampusSync, renderSlideOver };
})();
