(function () {
  const now = Date.now(), H = 3600e3;

  const ICONS = {
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
    pinFilled: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
    chevronDown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
    chevronRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/></svg>',
    arrowUpRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 7h10v10"/><path d="M7 17 17 7"/></svg>',
    minimize: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="m14 10 7-7"/><path d="m3 21 7-7"/></svg>',
    maximize: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>'
  };

  function createStore() {
    const state = {
      projects: [
        { id: "p-livecase", name: "LiveCase", color: "#4F6DF5", desc: "Server, storefront & bug fixes" },
        { id: "p-growth", name: "Growthinator", color: "#E06B47", desc: "Sales funnel, blog & outreach" },
        { id: "p-freddai", name: "Freddai", color: "#239B7E", desc: "App UI, voice & virtual office" },
        { id: "p-tally", name: "Tally Studio", color: "#8B5FD6", desc: "Video reels & creative exports" },
        { id: "p-personal", name: "Personal", color: "#C98D1D", desc: "Inbox, schedule & daily briefs" }
      ],
      threads: [
        {
          id: "t1", projectId: "p-livecase", status: "working", pinned: true,
          title: "Compress oversized hero & catalog images",
          progress: "Optimizing 19 of 28 assets (-14.2 MB)…",
          updated: "Now",
          messages: [
            { from: "user", text: "Compress the oversized non-catalog images on LiveCase." },
            { from: "agent", text: "Running WebP pass across 28 assets now (19 done). Homepage weight is already down 38%." }
          ]
        },
        {
          id: "t2", projectId: "p-livecase", status: "updated", pinned: true,
          title: "LiveCase pending bug reports",
          progress: "Triaged 7 reports · 2 patches ready to check",
          updated: "8m",
          messages: [
            { from: "agent", text: "Grouped the 7 pending bug reports into 2 quick patches and 5 customer replies." },
            { from: "agent", text: "Both patches pass tests locally whenever you want to take a look." }
          ]
        },
        {
          id: "t3", projectId: "p-livecase", status: "done", pinned: false,
          title: "Homepage business markup schema",
          progress: "Validated across 14 pages",
          updated: "1h",
          messages: [
            { from: "agent", text: "Added clean JSON-LD schema and verified zero validator warnings." }
          ]
        },
        {
          id: "t4", projectId: "p-livecase", status: "done", pinned: false,
          title: "Video-avatar HeyGen sync script",
          progress: "Webhook retry logic updated",
          updated: "3h",
          messages: [
            { from: "agent", text: "Added exponential backoff and structured logs for HeyGen callback jobs." }
          ]
        },
        {
          id: "t5", projectId: "p-growth", status: "working", pinned: true,
          title: "Sales funnel & Q4 content generation",
          progress: "Drafting 3 customer case studies…",
          updated: "Now",
          messages: [
            { from: "user", text: "Build out the Q4 sales funnel sequence and 3 customer stories." },
            { from: "agent", text: "Email 1 and 2 are drafted; writing the third customer story now." }
          ]
        },
        {
          id: "t6", projectId: "p-growth", status: "updated", pinned: true,
          title: "Blog post search performance check",
          progress: "2 comparison guides jumped +44%",
          updated: "19m",
          messages: [
            { from: "agent", text: "Pulled last 30 days of search impressions. Comparison guides drove 62% of new signups." }
          ]
        },
        {
          id: "t7", projectId: "p-growth", status: "done", pinned: false,
          title: "Lucy pending follow-ups",
          progress: "4 Gmail drafts saved",
          updated: "2h",
          messages: [
            { from: "agent", text: "Saved 4 personalized follow-ups in your Gmail drafts folder." }
          ]
        },
        {
          id: "t8", projectId: "p-freddai", status: "working", pinned: true,
          title: "Polish split-screen dashboard flow",
          progress: "Refining live thread arrival animation…",
          updated: "Now",
          messages: [
            { from: "agent", text: "Wiring Master Chief dispatch directly into the project cards with live spinners." }
          ]
        },
        {
          id: "t9", projectId: "p-freddai", status: "done", pinned: false,
          title: "Markdown color & code block support",
          progress: "Merged and verified on macOS + iOS",
          updated: "4h",
          messages: [
            { from: "agent", text: "Syntax colors and inline pills now render cleanly in both light and dark modes." }
          ]
        },
        {
          id: "t10", projectId: "p-tally", status: "updated", pinned: false,
          title: "Export 9:16 launch reel captions",
          progress: "2 caption cuts rendered in outputs",
          updated: "34m",
          messages: [
            { from: "agent", text: "Rendered both Clean Editorial and Bold Kinetic cuts." }
          ]
        },
        {
          id: "t11", projectId: "p-tally", status: "done", pinned: false,
          title: "Organize brand asset exports",
          progress: "All SVGs normalized",
          updated: "1d",
          messages: [
            { from: "agent", text: "Cleaned up viewBoxes and exported crisp PNG fallbacks." }
          ]
        },
        {
          id: "t12", projectId: "p-personal", status: "done", pinned: false,
          title: "Morning inbox & calendar brief",
          progress: "38 newsletters archived · 2 replies flagged",
          updated: "8:30 AM",
          messages: [
            { from: "agent", text: "Afternoon is clear from 2 PM to 4:30 PM." }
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
          id: "pg1", title: "Today's Snapshot", scope: "Workspace", updated: "14m ago",
          stats: [
            { label: "Running now", value: "3" },
            { label: "Pinned follow-ups", value: "5" },
            { label: "Completed today", value: "6" }
          ],
          bullets: [
            "LiveCase image compression is 68% complete (-14.2 MB saved).",
            "Growthinator comparison guides are up +44% in organic clicks.",
            "Freddai split-screen redesign prototypes are active."
          ]
        },
        {
          id: "pg2", title: "LiveCase Release Notes", scope: "LiveCase", updated: "2h ago",
          stats: [
            { label: "Patches ready", value: "2" },
            { label: "SEO pages", value: "14 / 14" },
            { label: "Status", value: "Green" }
          ],
          bullets: [
            "Structured JSON-LD schema validated across all 14 pages.",
            "HeyGen webhook retry backoff deployed to staging."
          ]
        }
      ],
      conversations: [
        {
          id: "m1", role: "chief", time: "22m ago",
          text: "Morning Denis. Tell me what you want kicked off — you'll see each thread drop straight into its project on the right."
        },
        {
          id: "m2", role: "user", time: "14m ago",
          text: "Have LiveCase shrink the oversized hero images, and ask Growthinator to draft the Q4 sales funnel content."
        },
        {
          id: "m3", role: "chief", time: "14m ago",
          text: "Both are running in their projects now. I pinned them so you can follow through easily.",
          linkedThreadIds: ["t1", "t5"]
        }
      ],
      suggestions: [
        { label: "Verify Safari checkout in LiveCase", text: "Ask LiveCase to test the full checkout flow on Safari", projectId: "p-livecase" },
        { label: "Audit top 5 Growthinator leads", text: "Have Growthinator prepare outreach notes for the top 5 leads", projectId: "p-growth" },
        { label: "Cut 15s teaser in Tally Studio", text: "Ask Tally Studio to render a 15-second vertical teaser cut", projectId: "p-tally" },
        { label: "Check Freddai iOS voice latency", text: "Ask Freddai to measure voice-start latency on iPhone", projectId: "p-freddai" }
      ],
      quotas: [
        { name: "Smart Routing", detail: "Auto · Fast + Deep", pct: 92 },
        { name: "Claude", detail: "86% left · 5d", pct: 86 },
        { name: "Codex", detail: "88% left · 12h", pct: 88 },
        { name: "Copilot", detail: "99% left", pct: 99 }
      ],
      activePanel: null, // { kind: 'thread'|'project'|'page', id }
      selectedProject: null,
      listening: false,
      justArrivedId: null,
      officeCompact: false
    };

    const listeners = new Set();
    let seq = 200;
    let voiceTimer = null;

    function notify() {
      listeners.forEach((fn) => fn(state));
    }

    function guessProject(text) {
      const s = text.toLowerCase();
      if (s.includes("growth") || s.includes("lead") || s.includes("blog") || s.includes("funnel") || s.includes("outreach") || s.includes("email")) return "p-growth";
      if (s.includes("tally") || s.includes("video") || s.includes("reel") || s.includes("teaser") || s.includes("caption")) return "p-tally";
      if (s.includes("personal") || s.includes("inbox") || s.includes("calendar")) return "p-personal";
      if (s.includes("freddai") || s.includes("ios") || s.includes("voice") || s.includes("dashboard") || s.includes("office")) return "p-freddai";
      return "p-livecase";
    }

    function dispatchCommand(rawText, forcedProjectId, autoPin) {
      const text = (rawText || "").trim();
      if (!text) return null;
      const projectId = forcedProjectId || guessProject(text);
      const proj = state.projects.find((p) => p.id === projectId) || state.projects[0];
      const id = "t-live-" + (++seq);
      const shortTitle = text.length > 52 ? text.slice(0, 49) + "…" : text;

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
          { from: "agent", text: "Picked up from Master Chief. Loading " + proj.name + " workspace now…" }
        ]
      };
      state.threads.unshift(thread);
      state.justArrivedId = id;
      state.conversations.push({
        id: "c-" + seq,
        role: "chief",
        time: "Just now",
        text: "Dropped into " + proj.name + " — you can watch it load right there, and pin/unpin it anytime.",
        linkedThreadIds: [id]
      });
      notify();

      setTimeout(() => {
        if (state.justArrivedId === id) {
          state.justArrivedId = null;
          notify();
        }
      }, 2600);

      setTimeout(() => {
        const t = state.threads.find((x) => x.id === id);
        if (!t || t.status !== "starting") return;
        t.status = "working";
        t.progress = "Running task & gathering output…";
        t.messages.push({ from: "agent", text: "Working through the steps now — making steady progress." });
        notify();
      }, 1300);

      setTimeout(() => {
        const t = state.threads.find((x) => x.id === id);
        if (!t || t.status !== "working") return;
        t.status = "updated";
        t.updated = "Just now";
        t.progress = "Finished — reply ready to check";
        t.messages.push({ from: "agent", text: "All done! Here is the summary whenever you want to follow through." });
        notify();
      }, 6500);

      return thread;
    }

    function toggleVoice() {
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
        dispatchCommand(sample.text, sample.projectId, true);
      }, 1700);
    }

    function togglePin(id) {
      const t = state.threads.find((x) => x.id === id);
      if (!t) return;
      t.pinned = !t.pinned;
      notify();
    }

    function markRead(id) {
      const t = state.threads.find((x) => x.id === id);
      if (!t) return;
      if (t.status === "updated") {
        t.status = "done";
        notify();
      }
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
        t.messages.push({ from: "agent", text: "Got it — updated the work based on your note." });
        notify();
      }, 2800);
    }

    function getCounts() {
      let working = 0, pinned = 0, updated = 0, done = 0;
      for (const t of state.threads) {
        if (t.status === "working" || t.status === "starting") working++;
        else if (t.status === "updated") updated++;
        else done++;
        if (t.pinned) pinned++;
      }
      return { working, pinned, updated, done };
    }

    function getProject(id) {
      return state.projects.find((p) => p.id === id) || state.projects[0];
    }

    function sortThreadsForProject(list) {
      return [...list].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const rank = (s) => (s === "starting" ? 0 : s === "working" ? 1 : s === "updated" ? 2 : 3);
        return rank(a.status) - rank(b.status);
      });
    }

    return {
      state,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      dispatchCommand,
      toggleVoice,
      togglePin,
      markRead,
      addReply,
      getCounts,
      getProject,
      sortThreadsForProject,
      openPanel(kind, id) {
        if (kind === "thread") markRead(id);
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
    // Keep the office calm: only actively working/starting agents show green badges; no orange ! or R1 badge clutter
    return threads.map((t) => ({
      id: t.id,
      projectId: t.projectId,
      title: t.title,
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
      const isLoading = t.status === "working" || t.status === "starting";
      body.innerHTML = `
        <div class="drawer-head">
          <div class="drawer-kicker">
            <span class="pdot" style="background:${p.color}"></span>
            <span>${escapeHtml(p.name)}</span>
            <span class="drawer-state-pill ${isLoading ? "is-loading" : ""}">
              ${isLoading ? '<span class="mini-spin"></span> Working' : t.status === "updated" ? "New reply" : "Done"}
            </span>
          </div>
          <div style="display:flex;gap:6px">
            <button class="pin-action-btn ${t.pinned ? "pinned" : ""}" data-drawer-pin="${t.id}" type="button" title="${t.pinned ? "Unpin" : "Pin to follow through"}">
              ${t.pinned ? ICONS.pinFilled : ICONS.pin}
              <span>${t.pinned ? "Pinned" : "Pin"}</span>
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
      const pts = store.sortThreadsForProject(store.state.threads.filter((t) => t.projectId === p.id));
      body.innerHTML = `
        <div class="drawer-head">
          <div class="drawer-kicker"><span class="pdot" style="background:${p.color}"></span>Project</div>
          <button class="icon-btn" data-close-drawer aria-label="Close">${ICONS.x}</button>
        </div>
        <h2 class="drawer-title">${escapeHtml(p.name)}</h2>
        <p class="drawer-sub">${escapeHtml(p.desc)}</p>
        <form class="drawer-form" style="margin-bottom:16px" data-project-order="${p.id}">
          <input type="text" placeholder="Start a new thread in ${escapeHtml(p.name)}…" autocomplete="off" />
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
                <button class="pin-icon-btn ${t.pinned ? "pinned" : ""}" data-drawer-pin="${t.id}" type="button" aria-label="Toggle pin">
                  ${t.pinned ? ICONS.pinFilled : ICONS.pin}
                </button>
              </div>
            `;
          }).join("")}
        </div>
      `;
    } else if (panel.kind === "page") {
      const pg = store.state.pages.find((x) => x.id === panel.id) || store.state.pages[0];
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
        <ul class="drawer-bullets">
          ${pg.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}
        </ul>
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

  window.FREDDAI_SPLIT = { ICONS, createStore, escapeHtml, mountCampusSync, renderSlideOver };
})();
