/* Shared realistic Freddai dashboard dataset, SVG icon set, and interactive controller
   Used by all 5 design variations so EVERY element on the real Freddai dashboard is present
   and interactive, while each variation defines its own complete layout and visual system. */
(function () {
  const now = Date.now();
  const H = 3600e3;

  const ICONS = {
    sidebar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>',
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="14" height="12" rx="2.5"/><path d="m22 8-6 4 6 4z"/></svg>',
    camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>',
    more: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/></svg>',
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/></svg>',
    briefcase: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>',
    grip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>',
    terminal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
    compass: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
    eyeOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.9 4.2A10 10 0 0 1 12 4c7 0 10 8 10 8a17 17 0 0 1-2.2 3.2M6.6 6.6A17 17 0 0 0 2 12s3 8 10 8a9.7 9.7 0 0 0 5.4-1.6M2 2l20 20"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
    mute: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4zM22 9l-6 6M16 9l6 6"/></svg>',
    volume: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/></svg>',
    expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
    chevDown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
    chevRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
    doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>',
    arrowUpRight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7M7 7h10v10"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2" fill="currentColor"/><circle cx="15" cy="12" r="2" fill="currentColor"/><circle cx="10" cy="18" r="2" fill="currentColor"/></svg>',
    pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z"/></svg>',
  };

  function makeInitialData() {
    return {
      counters: { today: 66, lifetime: 1585, notifications: 7 },
      accounts: [
        { id: "codex-lc", name: "Codex · LC", pct: 88, tone: "ok" },
        { id: "claude-lc", name: "Claude · LC", pct: 18, tone: "warn" },
        { id: "codex-rs", name: "Codex · RS", pct: 100, tone: "ok" },
      ],
      workspaces: [
        { id: "pinned", name: "Pinned", hiddenCount: 0, boards: [] },
        {
          id: "livecase",
          name: "LiveCase",
          hiddenCount: 2,
          boards: [{ id: "b-lc-road", title: "LiveCase Roadmap", updated: "Updated 2h ago", status: "ok" }],
        },
        {
          id: "recursive",
          name: "Recursive",
          hiddenCount: 1,
          boards: [{ id: "b-rec-fun", title: "Sales Funnel", updated: "Updated 45m ago", status: "ok" }],
        },
      ],
      projects: [
        {
          id: "p-freddai", name: "Freddai", color: "#5b7ce6", workspace: "pinned",
          serverRunning: true, managerWaiting: false,
          boards: [{ id: "b-f-rel", title: "Release 1.4", status: "ok" }],
        },
        {
          id: "p-lc-server", name: "LiveCasePlus Server", color: "#2d9d78", workspace: "pinned",
          serverRunning: true, managerWaiting: true,
          boards: [{ id: "b-lc-api", title: "API Health", status: "ok" }],
        },
        {
          id: "p-lc-agent", name: "LC - Agent", color: "#8c65d3", workspace: "livecase",
          serverRunning: false, managerWaiting: false,
          boards: [{ id: "b-lca-eval", title: "Eval Matrix", status: "ok" }],
        },
        {
          id: "p-lc-skill", name: "LiveCase Skill Co-author", color: "#d4793a", workspace: "livecase",
          serverRunning: false, managerWaiting: false,
          boards: [],
        },
        {
          id: "p-rec-eng", name: "Recursive Engine", color: "#2a8cb8", workspace: "recursive",
          serverRunning: true, managerWaiting: false,
          boards: [{ id: "b-re-bench", title: "Benchmarks", status: "ok" }],
        },
        {
          id: "p-rec-sales", name: "Recursive Sales", color: "#c95b7d", workspace: "recursive",
          serverRunning: false, managerWaiting: true,
          boards: [{ id: "b-rs-pipe", title: "Pipeline Q4", status: "ok" }],
        },
        {
          id: "p-tally", name: "Tally Studio", color: "#c98b2e", workspace: "recursive",
          serverRunning: false, managerWaiting: false,
          boards: [],
        },
      ],
      threads: [
        {
          id: "t1", projectId: "p-lc-server", title: "Run production schema migration for auth tokens",
          state: "needs-you", updated: "6m ago", pinned: true,
          requestKind: "Permission",
          requestPrompt: "Run `pnpm db:migrate --env=staging` against the LiveCase staging cluster?",
          requestDetail: "Applies 2 additive columns to `oauth_sessions`. Zero destructive statements detected.",
        },
        {
          id: "t2", projectId: "p-rec-sales", title: "Confirm Q4 partner outreach email copy",
          state: "needs-you", updated: "19m ago", pinned: false,
          requestKind: "Question",
          requestPrompt: "Send the 14 drafted follow-ups from `denis@recursive.ai` or save as Gmail drafts?",
          requestDetail: "Drafts include custom case-study metrics per lead. Ready whenever you approve.",
        },
        { id: "t3", projectId: "p-freddai", title: "Polish dashboard design hierarchy & spacing", state: "working", updated: "Just now", pinned: true },
        { id: "t4", projectId: "p-freddai", title: "Sync iOS companion voice waveform states", state: "working", updated: "4m ago", pinned: false },
        { id: "t5", projectId: "p-rec-eng", title: "Optimize vector index batch ingestion", state: "working", updated: "11m ago", pinned: false },
        { id: "t6", projectId: "p-lc-agent", title: "Audit tool-call retry backoff on 429s", state: "review", updated: "28m ago", pinned: false },
        { id: "t7", projectId: "p-lc-skill", title: "Validate authoring template schema v3", state: "done", updated: "42m ago", pinned: false },
        { id: "t8", projectId: "p-freddai", title: "Fix unread badge count after archive", state: "done", updated: "1h ago", pinned: false },
        { id: "t9", projectId: "p-lc-server", title: "Patch webhook signature verification", state: "done", updated: "2h ago", pinned: false },
        { id: "t10", projectId: "p-tally", title: "Export 9:16 social teaser with dynamic captions", state: "done", updated: "3h ago", pinned: false },
        { id: "t11", projectId: "p-rec-sales", title: "Enrich inbound demo leads from Clearbit", state: "done", updated: "4h ago", pinned: false },
        { id: "t12", projectId: "p-lc-agent", title: "Draft prompt evals for multi-turn memory", state: "idle", updated: "Yesterday", pinned: false },
        { id: "t13", projectId: "p-rec-eng", title: "Investigate cold-start latency spike", state: "idle", updated: "Yesterday", pinned: false },
        { id: "t14", projectId: "p-tally", title: "Test ambient audio ducking levels", state: "idle", updated: "2d ago", pinned: false },
      ],
      schedules: [
        { id: "s1", name: "Snapshot refresh", dueAt: now + 1.2 * H },
        { id: "s2", name: "Morning inbox triage", dueAt: now + 9.5 * H },
        { id: "s3", name: "Weekly digest", dueAt: now + 26 * H },
      ],
      globalBoards: [
        { id: "gb1", title: "Snapshot", updated: "Updated 18m ago", status: "ok", desc: "LiveCase & Recursive at a glance" },
        { id: "gb2", title: "Weekly digest", updated: "Updated yesterday", status: "ok", desc: "Shipped work & open decisions" },
        { id: "gb3", title: "Inbox & CRM Pulse", updated: "Refreshing…", status: "refreshing", desc: "VIP replies & active leads" },
      ],
      statsByRange: {
        "Today": {
          comparison: "yesterday",
          tiles: [
            { value: "66", label: "Messages sent", delta: "+18% vs yesterday", trend: "up", spark: [18, 24, 31, 27, 45, 56, 66] },
            { value: "14", label: "Active threads", delta: "+3 vs yesterday", trend: "up", spark: [7, 9, 12, 10, 11, 11, 14] },
            { value: "23", label: "Git commits", delta: "+5 vs yesterday", trend: "up", spark: [9, 14, 11, 16, 19, 18, 23] },
            { value: "1.8k", label: "Words written", delta: "-6% vs yesterday", trend: "down", spark: [12, 19, 21, 15, 22, 20, 18] },
          ],
          hours: [0,0,0,0,0,0,1,3,7,9,8,6,4,5,9,11,7,6,4,3,2,1,0,0],
          axis: ["00", "06", "12", "18", "23"],
          totalMsg: 86,
        },
        "Yesterday": {
          comparison: "previous day",
          tiles: [
            { value: "56", label: "Messages sent", delta: "+9% vs Mon", trend: "up", spark: [20, 29, 25, 38, 41, 51, 56] },
            { value: "11", label: "Active threads", delta: "Same as Mon", trend: "flat", spark: [8, 10, 9, 11, 12, 11, 11] },
            { value: "18", label: "Git commits", delta: "+2 vs Mon", trend: "up", spark: [8, 12, 15, 11, 14, 16, 18] },
            { value: "1.9k", label: "Words written", delta: "+11% vs Mon", trend: "up", spark: [11, 14, 16, 17, 15, 17, 19] },
          ],
          hours: [0,0,0,0,0,0,0,2,5,8,7,9,3,6,7,8,6,5,3,2,1,1,0,0],
          axis: ["00", "06", "12", "18", "23"],
          totalMsg: 73,
        },
        "Past week": {
          comparison: "previous week",
          tiles: [
            { value: "384", label: "Messages sent", delta: "+22% vs prev wk", trend: "up", spark: [42, 51, 49, 63, 57, 56, 66] },
            { value: "47", label: "Active threads", delta: "+8 vs prev wk", trend: "up", spark: [6, 8, 7, 9, 8, 9, 14] },
            { value: "119", label: "Git commits", delta: "+14% vs prev wk", trend: "up", spark: [12, 19, 15, 22, 18, 15, 23] },
            { value: "11.4k", label: "Words written", delta: "+16% vs prev wk", trend: "up", spark: [14, 18, 16, 21, 17, 19, 18] },
          ],
          hours: [42, 51, 49, 63, 57, 56, 66],
          axis: ["Dec 3", "Dec 9"],
          totalMsg: 384,
        },
        "Past month": {
          comparison: "previous 30 days",
          tiles: [
            { value: "1,585", label: "Messages sent", delta: "+31% vs prev 30d", trend: "up", spark: [35, 44, 52, 48, 61, 58, 66] },
            { value: "162", label: "Active threads", delta: "+24 vs prev 30d", trend: "up", spark: [18, 22, 24, 21, 26, 25, 28] },
            { value: "468", label: "Git commits", delta: "+19% vs prev 30d", trend: "up", spark: [14, 18, 16, 22, 19, 21, 24] },
            { value: "44.2k", label: "Words written", delta: "+12% vs prev 30d", trend: "up", spark: [12, 16, 18, 17, 21, 20, 22] },
          ],
          hours: [34,41,52,29,48,61,55,44,38,63,71,49,54,66,58,42,39,60,68,51,45,57,62,48,53,64,59,47,56,66],
          axis: ["Nov 10", "Dec 9"],
          totalMsg: 1585,
        },
      },
      extras: [
        { label: "Current streak", value: "19 days" },
        { label: "Longest streak", value: "34 days" },
        { label: "Busiest day", value: "Tue 3 Dec · 142" },
        { label: "Avg words/message", value: "28" },
        { label: "Models", value: "Claude 64% · Codex 36%" },
      ],
      summaries: [
        {
          id: "sum-today",
          label: "Today",
          threads: 14,
          meta: "generated 18:40 by claude",
          open: true,
          bullets: [
            { proj: "Freddai", text: "Fixed sidebar unread badge drift after archive and started dashboard visual hierarchy exploration." },
            { proj: "LiveCasePlus Server", text: "Patched webhook signature validation; staging auth-token schema migration is ready for your approval." },
            { proj: "Recursive Sales", text: "Enriched 14 Q4 partner leads and drafted personalized follow-ups awaiting send/draft confirmation." },
          ],
        },
        {
          id: "sum-yest",
          label: "Yesterday",
          threads: 19,
          meta: "generated 22:15 by claude",
          open: false,
          bullets: [
            { proj: "Recursive Engine", text: "Cut batch vector embedding memory usage by 38% across parallel workers." },
            { proj: "Tally Studio", text: "Shipped vertical 9:16 caption presets and exported two launch teaser cuts." },
          ],
        },
        {
          id: "sum-mon",
          label: "Monday, 7 Dec",
          threads: 11,
          meta: null,
          open: false,
          bullets: null,
        },
      ],
    };
  }

  // Deterministic 26x7 heatmap matrix
  function buildHeatmap(metric) {
    const weeks = 26, days = 7;
    const seed = metric === "commits" ? 137 : 293;
    const cols = [];
    let total = 0;
    for (let w = 0; w < weeks; w++) {
      const col = [];
      for (let d = 0; d < days; d++) {
        const idx = w * 7 + d;
        const wave = Math.sin((idx + seed) * 0.43) * 0.5 + Math.cos((w * 3.1 + d * 1.7 + seed)) * 0.5;
        const weekendPenalty = (d === 0 || d === 6) ? 0.55 : 1;
        const recentBoost = w > 18 ? 1.25 : 1;
        const raw = Math.max(0, (wave + 0.55) * 3.1 * weekendPenalty * recentBoost);
        const level = raw < 0.7 ? 0 : raw < 1.5 ? 1 : raw < 2.3 ? 2 : raw < 3.1 ? 3 : 4;
        const count = level === 0 ? 0 : level * (metric === "commits" ? 3 : 11) + ((idx * 7) % 5);
        total += count;
        col.push({ level, count });
      }
      cols.push(col);
    }
    return { cols, total };
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function formatInlineCode(s) {
    return esc(s).replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
  }

  function statusColor(s) {
    return {
      "needs-you": "var(--needs, #f5a524)",
      working: "var(--working, #2fb36d)",
      starting: "var(--working, #2fb36d)",
      review: "var(--review, #4f7bff)",
      failed: "var(--failed, #e5484d)",
      done: "var(--done, #8a8fa3)",
      idle: "var(--idle, #b8bac4)",
    }[s] || "var(--done, #8a8fa3)";
  }

  function statusLabel(s) {
    return {
      "needs-you": "Needs you",
      working: "Working",
      starting: "Starting",
      review: "Review",
      failed: "Failed",
      done: "Done",
      idle: "Idle",
    }[s] || s;
  }

  // ProjectPill: ALWAYS uses shared recipe (bordered pill, color dot on left, project name)
  function projectPillHtml(project) {
    if (!project) return "";
    return `<span class="project-pill"><i class="project-pill-dot" style="background:${project.color}"></i><span>${esc(project.name)}</span></span>`;
  }

  window.FREDDAI_ENGINE = {
    ICONS,
    esc,
    statusColor,
    statusLabel,
    projectPillHtml,
    init(config) {
      const state = {
        data: makeInitialData(),
        sidebarTab: "projects",
        sidebarNav: "dashboard",
        sidebarCollapsed: false,
        search: "",
        statsRange: "Today",
        heatmapMetric: "commits",
        officeMuted: true,
        officeHideHidden: true,
        officeExpanded: false,
        voiceNote: "",
        toast: "",
      };

      const $ = (sel, root = document) => root.querySelector(sel);
      const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
      const projectById = (id) => state.data.projects.find(p => p.id === id);

      let campus = null;

      function counts() {
        const th = state.data.threads;
        return {
          needs: th.filter(t => t.state === "needs-you").length,
          working: th.filter(t => t.state === "working" || t.state === "starting").length,
          done: th.filter(t => t.state === "done").length,
          review: th.filter(t => t.state === "review").length,
        };
      }

      function showToast(msg) {
        let el = $("#fd-toast");
        if (!el) {
          el = document.createElement("div");
          el.id = "fd-toast";
          el.className = "fd-toast";
          document.body.appendChild(el);
        }
        el.textContent = msg;
        el.classList.add("show");
        clearTimeout(el._t);
        el._t = setTimeout(() => el.classList.remove("show"), 2600);
      }

      function renderSidebar() {
        const el = $("[data-slot='sidebar-list']");
        if (!el) return;
        const q = state.search.trim().toLowerCase();
        if (state.sidebarTab === "recent") {
          const list = state.data.threads.filter(t => !q || t.title.toLowerCase().includes(q) || (projectById(t.projectId)?.name || "").toLowerCase().includes(q));
          el.innerHTML = `<div class="sb-recent-list">${list.slice(0, 11).map(t => {
            const p = projectById(t.projectId);
            return `<button type="button" class="sb-thread-row" data-open-thread="${t.id}">
              <span class="sb-thread-ico">${ICONS.terminal}</span>
              <span class="sb-thread-main"><span class="sb-thread-title">${esc(t.title)}</span><span class="sb-thread-sub">${esc(p?.name || "")} · ${esc(t.updated)}</span></span>
              <i class="status-dot" style="background:${statusColor(t.state)}" title="${statusLabel(t.state)}"></i>
            </button>`;
          }).join("")}</div>`;
        } else {
          el.innerHTML = state.data.projects.map(p => {
            const threads = state.data.threads.filter(t => t.projectId === p.id && (!q || t.title.toLowerCase().includes(q) || p.name.toLowerCase().includes(q)));
            if (q && !threads.length) return "";
            return `<div class="sb-proj-group">
              <div class="sb-proj-head">
                <span class="sb-grip">${ICONS.grip}</span>
                <span class="sb-folder" style="color:${p.color}">${ICONS.folder}</span>
                <span class="sb-proj-name">${esc(p.name)}</span>
                <span class="sb-proj-actions">
                  <button type="button" title="More actions">${ICONS.more}</button>
                  <button type="button" title="Manager" class="${p.managerWaiting ? "has-needs" : ""}">${ICONS.briefcase}</button>
                  <button type="button" title="Dictate to ${esc(p.name)}" data-dictate-proj="${p.id}">${ICONS.mic}</button>
                  <button type="button" title="New thread" data-new-thread="${p.id}">${ICONS.plus}</button>
                </span>
              </div>
              <div class="sb-proj-threads">
                ${threads.slice(0, 3).map(t => `<button type="button" class="sb-thread-row" data-open-thread="${t.id}">
                  <span class="sb-thread-ico">${ICONS.terminal}</span>
                  <span class="sb-thread-title">${esc(t.title)}</span>
                  <i class="status-dot" style="background:${statusColor(t.state)}" title="${statusLabel(t.state)}"></i>
                </button>`).join("")}
              </div>
            </div>`;
          }).join("");
        }

        // Footer accounts
        const foot = $("[data-slot='sidebar-accounts']");
        if (foot) {
          foot.innerHTML = state.data.accounts.map(a => `
            <div class="sb-acct">
              <div class="sb-acct-top"><span>${esc(a.name)}</span><strong>${a.pct}%</strong></div>
              <div class="sb-acct-bar"><i style="width:${a.pct}%" data-tone="${a.tone}"></i></div>
            </div>
          `).join("");
        }
      }

      function renderStatusAndCommander() {
        const c = counts();
        const moodEl = $("[data-slot='workspace-mood']");
        if (moodEl) {
          const title = c.working ? "Working" : c.needs ? "Waiting on you" : "All quiet";
          const parts = [];
          if (c.working) parts.push(`${c.working} working`);
          if (c.needs) parts.push(`${c.needs} needs you`);
          moodEl.innerHTML = `<strong class="mood-label">${title}</strong><span class="mood-sub">${parts.join(" · ") || "All quiet"}</span>`;
        }
        const avEl = $("[data-slot='chief-avatar']");
        if (avEl && !avEl.dataset.mounted) {
          avEl.innerHTML = window.FREDDAI_DORMOUSE_SVG || "";
          avEl.dataset.mounted = "1";
        }
        const pillEl = $("[data-slot='chief-pill']");
        if (pillEl) {
          pillEl.innerHTML = `
            <span class="cp-item cp-needs" data-active="${c.needs > 0}"><b>${c.needs}</b> needs you</span>
            <span class="cp-sep">·</span>
            <span class="cp-item cp-run"><b>${c.working}</b> running</span>
            <span class="cp-sep">·</span>
            <span class="cp-item cp-done"><b>${c.done}</b> done</span>
          `;
        }
        const noteEl = $("[data-slot='chief-note']");
        if (noteEl) {
          noteEl.textContent = state.voiceNote || "Ready for voice or text orders";
          noteEl.dataset.live = state.voiceNote ? "true" : "false";
        }
      }

      function renderNeedsYou() {
        const wrap = $("[data-slot='needs-you']");
        const countEl = $("[data-slot='needs-count']");
        const waiting = state.data.threads.filter(t => t.state === "needs-you");
        if (countEl) countEl.textContent = String(waiting.length);
        if (!wrap) return;
        if (!waiting.length) {
          wrap.innerHTML = `<div class="needs-empty"><span>${ICONS.check}</span><div><strong>All caught up</strong><p>No approvals or questions waiting on you right now.</p></div></div>`;
          return;
        }
        wrap.innerHTML = waiting.map(t => {
          const p = projectById(t.projectId);
          return `<article class="needs-card" data-thread="${t.id}">
            <div class="needs-head">
              ${projectPillHtml(p)}
              <strong class="needs-title">${esc(t.title)}</strong>
              <span class="needs-age">${esc(t.updated)}</span>
              <button type="button" class="needs-open-btn" data-open-thread="${t.id}">Open thread ${ICONS.arrowUpRight}</button>
            </div>
            <div class="needs-body">
              <div class="needs-prompt">${formatInlineCode(t.requestPrompt || "Waiting for your confirmation to continue.")}</div>
              ${t.requestDetail ? `<div class="needs-detail">${formatInlineCode(t.requestDetail)}</div>` : ""}
            </div>
            <div class="needs-actions">
              <button type="button" class="btn-allow" data-resolve="${t.id}" data-action="allow">${ICONS.check} Allow</button>
              <button type="button" class="btn-session" data-resolve="${t.id}" data-action="session">Allow for session</button>
              <button type="button" class="btn-deny" data-resolve="${t.id}" data-action="deny">${ICONS.x} Deny</button>
            </div>
          </article>`;
        }).join("");
      }

      function renderGlobalBoards() {
        const el = $("[data-slot='global-boards']");
        if (!el) return;
        el.innerHTML = `
          <div class="boards-list">
            ${state.data.globalBoards.map(b => `
              <button type="button" class="board-chip" data-status="${b.status}" data-open-board="${b.id}">
                <span class="board-chip-ico">${ICONS.doc}</span>
                <span class="board-chip-body">
                  <span class="board-chip-title">${esc(b.title)}</span>
                  <span class="board-chip-meta">${b.status === "refreshing" ? '<i class="spin-dot"></i>' : ""}${esc(b.updated)}</span>
                </span>
              </button>
            `).join("")}
          </div>
          <button type="button" class="boards-all-btn" data-open-boards-hub>All boards ${ICONS.arrowUpRight}</button>
        `;
      }

      function renderProjects() {
        const el = $("[data-slot='projects-groups']");
        if (!el) return;
        el.innerHTML = state.data.workspaces.map(ws => {
          const projs = state.data.projects.filter(p => p.workspace === ws.id);
          if (!projs.length) return "";
          return `<div class="ws-group">
            <div class="ws-head">
              <h3 class="ws-name">${esc(ws.name)}</h3>
              ${ws.hiddenCount > 0 ? `<button type="button" class="ws-hidden-btn" title="Show ${ws.hiddenCount} hidden projects">${ICONS.eyeOff}<span>${ws.hiddenCount}</span></button>` : ""}
              ${ws.boards.length ? `<div class="ws-boards">${ws.boards.map(b => `<button type="button" class="board-chip board-chip--sm" data-open-board="${b.id}">${ICONS.doc}<span>${esc(b.title)}</span><small>${esc(b.updated)}</small></button>`).join("")}</div>` : ""}
            </div>
            <div class="proj-grid">
              ${projs.map(p => {
                const pThreads = state.data.threads.filter(t => t.projectId === p.id).slice(0, 3);
                const runCount = pThreads.filter(t => t.state === "working").length;
                const needCount = pThreads.filter(t => t.state === "needs-you").length;
                return `<article class="proj-card" style="--proj-color:${p.color}" data-project="${p.id}">
                  <div class="proj-card-head">
                    <span class="proj-grip" title="Drag to reorder">${ICONS.grip}</span>
                    <button type="button" class="proj-title-btn" data-open-project="${p.id}">
                      <i class="proj-color-swatch" style="background:${p.color}"></i>
                      <strong style="color:${p.color}">${esc(p.name)}</strong>
                    </button>
                    <span class="proj-head-end">
                      ${p.serverRunning ? `<span class="server-pill" title="Dev server running"><i></i>Live</span>` : ""}
                      ${needCount ? `<span class="proj-badge proj-badge--needs">${needCount}</span>` : runCount ? `<span class="proj-badge proj-badge--run">${runCount}</span>` : ""}
                      <button type="button" class="icon-btn-xs" title="More actions">${ICONS.more}</button>
                    </span>
                  </div>
                  <div class="proj-actions-bar">
                    <button type="button" class="proj-act-btn ${p.managerWaiting ? "is-waiting" : ""}" title="Manager" data-open-manager="${p.id}">${ICONS.briefcase}<span>Manager</span></button>
                    <button type="button" class="proj-act-btn" title="New thread" data-new-thread="${p.id}">${ICONS.plus}</button>
                    <button type="button" class="proj-act-btn" title="Show and tell" data-show-and-tell="${p.id}">${ICONS.camera}</button>
                    <button type="button" class="proj-act-btn proj-act-mic" title="Dictate" data-dictate-proj="${p.id}">${ICONS.mic}</button>
                  </div>
                  <ul class="proj-threads">
                    ${pThreads.map(t => `<li>
                      <button type="button" class="proj-thread-row" data-open-thread="${t.id}">
                        <i class="status-dot" style="background:${statusColor(t.state)}" title="${statusLabel(t.state)}"></i>
                        <span class="proj-thread-title">${esc(t.title)}</span>
                        <span class="proj-thread-pin ${t.pinned ? "is-pinned" : ""}" title="${t.pinned ? "Pinned" : "Pin thread"}">${ICONS.pin}</span>
                      </button>
                    </li>`).join("")}
                  </ul>
                  ${p.boards.length ? `<div class="proj-card-foot">${p.boards.map(b => `<button type="button" class="board-chip board-chip--foot" data-open-board="${b.id}">${ICONS.doc}<span>${esc(b.title)}</span></button>`).join("")}</div>` : ""}
                </article>`;
              }).join("")}
            </div>
          </div>`;
        }).join("");
      }

      function renderRecent() {
        const el = $("[data-slot='recent-list']");
        if (!el) return;
        const recent = state.data.threads.filter(t => t.state !== "needs-you").slice(0, 6);
        el.innerHTML = recent.map(t => {
          const p = projectById(t.projectId);
          return `<li>
            <button type="button" class="recent-row" data-open-thread="${t.id}">
              <i class="status-dot" style="background:${statusColor(t.state)}" title="${statusLabel(t.state)}"></i>
              <span class="recent-title">${esc(t.title)}</span>
              <span class="recent-meta">${esc(t.updated)}</span>
              ${projectPillHtml(p)}
            </button>
          </li>`;
        }).join("");
      }

      function renderStats() {
        const wrap = $("[data-slot='stats-body']");
        if (!wrap) return;
        const view = state.data.statsByRange[state.statsRange];
        const hm = buildHeatmap(state.heatmapMetric);
        const topHour = Math.max(1, ...view.hours);

        const cell = 11, gap = 3, step = cell + gap;
        const gw = hm.cols.length * step - gap, gh = 7 * step - gap;
        const gridRects = hm.cols.map((col, w) => col.map((c, d) =>
          `<rect class="hm-cell" data-level="${c.level}" x="${w * step}" y="${d * step}" width="${cell}" height="${cell}" rx="2.5"><title>${c.count} ${state.heatmapMetric}</title></rect>`
        ).join("")).join("");

        wrap.innerHTML = `
          <div class="stats-tiles">
            ${view.tiles.map(t => {
              const top = Math.max(1, ...t.spark);
              return `<div class="stat-tile">
                <div class="stat-top">
                  <strong class="stat-val">${esc(t.value)}</strong>
                  <span class="stat-spark">${t.spark.map((v, i) => `<i data-last="${i === t.spark.length - 1}" style="height:${Math.max(18, Math.round((v / top) * 100))}%"></i>`).join("")}</span>
                </div>
                <div class="stat-label">${esc(t.label)}</div>
                <div class="stat-delta" data-trend="${t.trend}">${esc(t.delta)}</div>
              </div>`;
            }).join("")}
          </div>
          <div class="stats-charts">
            <div class="stat-panel stat-panel-grid">
              <div class="stat-panel-head">
                <span class="stat-panel-title">${state.heatmapMetric === "commits" ? "Commits" : "Messages"} · 26 weeks</span>
                <span class="stat-panel-right">
                  <span class="stat-panel-total">${hm.total.toLocaleString()} ${state.heatmapMetric}</span>
                  <span class="seg-mini">
                    <button type="button" data-hm="commits" aria-pressed="${state.heatmapMetric === "commits"}">Commits</button>
                    <button type="button" data-hm="messages" aria-pressed="${state.heatmapMetric === "messages"}">Messages</button>
                  </span>
                </span>
              </div>
              <div class="hm-wrap">
                <svg class="hm-svg" viewBox="0 0 ${gw} ${gh}" preserveAspectRatio="xMinYMid meet">${gridRects}</svg>
              </div>
              <div class="hm-legend">
                <span>Less</span>
                ${[0, 1, 2, 3, 4].map(l => `<i class="hm-key" data-level="${l}"></i>`).join("")}
                <span>More</span>
              </div>
            </div>
            <div class="stat-panel stat-panel-bars">
              <div class="stat-panel-head">
                <span class="stat-panel-title">Your messages · ${state.statsRange.toLowerCase()}</span>
                <span class="stat-panel-total">${view.totalMsg.toLocaleString()} messages</span>
              </div>
              <div class="hours-bars">
                ${view.hours.map(v => `<span class="hour-bar" data-empty="${v === 0}" style="height:${v ? Math.max(8, Math.round((v / topHour) * 100)) : 4}%"></span>`).join("")}
              </div>
              <div class="hours-axis">
                ${view.axis.map(a => `<span>${esc(a)}</span>`).join("")}
              </div>
            </div>
          </div>
          <dl class="stats-extras">
            ${state.data.extras.map(e => `<div><dt>${esc(e.label)}</dt><dd>${esc(e.value)}</dd></div>`).join("")}
          </dl>
        `;
      }

      function renderSummaries() {
        const el = $("[data-slot='summaries-list']");
        if (!el) return;
        el.innerHTML = state.data.summaries.map(s => `
          <section class="day-sum ${s.open ? "is-open" : ""}" data-sum="${s.id}">
            <header class="day-sum-head">
              <button type="button" class="day-sum-toggle" data-toggle-sum="${s.id}" aria-expanded="${s.open}">
                <span class="day-sum-chev">${s.open ? ICONS.chevDown : ICONS.chevRight}</span>
                <strong class="day-sum-label">${esc(s.label)}</strong>
                <span class="day-sum-count">${s.threads} threads</span>
              </button>
              <span class="day-sum-right">
                ${s.meta ? `<span class="day-sum-meta">${esc(s.meta)}</span>` : ""}
                <button type="button" class="day-sum-btn" data-gen-sum="${s.id}">${ICONS.refresh}<span>${s.bullets ? "Refresh" : "Generate"}</span></button>
              </span>
            </header>
            ${s.open ? `<div class="day-sum-body">
              ${s.bullets
                ? `<ul>${s.bullets.map(b => `<li><strong>${esc(b.proj)}:</strong> ${esc(b.text)}</li>`).join("")}</ul>`
                : `<p class="day-sum-muted">Not generated yet. Click Generate to summarize ${s.threads} threads.</p>`}
            </div>` : ""}
          </section>
        `).join("");
      }

      function mountOffice() {
        const stage = $("[data-slot='campus-stage']");
        if (!stage || !window.FreddaiCampus) return;
        campus = window.FreddaiCampus.mount(stage, {
          projects: state.data.projects.map(p => ({ id: p.id, name: p.name, color: p.color })),
          threads: state.data.threads.map(t => ({ id: t.id, projectId: t.projectId, title: t.title, state: t.state })),
          schedules: state.data.schedules,
          orientation: "auto",
          interactive: true,
          onOpenThread(id) {
            const t = state.data.threads.find(x => x.id === id);
            if (t) showToast(`Opened thread: ${t.title}`);
          },
          onSelectProject(id) {
            const p = projectById(id);
            if (p) showToast(`Focused project: ${p.name}`);
          },
        });
        window.addEventListener("resize", () => campus && campus.resize());
      }

      function syncCampus() {
        if (campus) {
          campus.setThreads(state.data.threads.map(t => ({ id: t.id, projectId: t.projectId, title: t.title, state: t.state })));
        }
      }

      function renderAll() {
        renderSidebar();
        renderStatusAndCommander();
        renderNeedsYou();
        renderGlobalBoards();
        renderProjects();
        renderRecent();
        renderStats();
        renderSummaries();
      }

      // Wire static icons
      $$("[data-icon]").forEach(el => {
        const k = el.getAttribute("data-icon");
        if (ICONS[k]) el.innerHTML = ICONS[k];
      });

      // Brand dormouse mini icon
      $$("[data-brand-icon]").forEach(el => {
        el.innerHTML = window.FREDDAI_DORMOUSE_SVG || "";
      });

      // Global click delegation
      document.addEventListener("click", (e) => {
        const btn = e.target.closest("button, [data-action-btn]");
        if (!btn) return;

        if (btn.matches("[data-toggle-theme]")) {
          const root = document.documentElement;
          const dark = root.getAttribute("data-theme") === "dark";
          if (dark) root.removeAttribute("data-theme");
          else root.setAttribute("data-theme", "dark");
          $$("[data-theme-label]").forEach(x => x.textContent = dark ? "Dark" : "Light");
          $$("[data-theme-icon]").forEach(x => x.innerHTML = dark ? ICONS.moon : ICONS.sun);
          return;
        }

        if (btn.matches("[data-toggle-sidebar]")) {
          state.sidebarCollapsed = !state.sidebarCollapsed;
          document.body.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
          setTimeout(() => campus && campus.resize(), 220);
          return;
        }

        if (btn.matches("[data-sb-tab]")) {
          state.sidebarTab = btn.getAttribute("data-sb-tab");
          $$("[data-sb-tab]").forEach(b => b.setAttribute("aria-pressed", String(b.getAttribute("data-sb-tab") === state.sidebarTab)));
          renderSidebar();
          return;
        }

        if (btn.matches("[data-range]")) {
          state.statsRange = btn.getAttribute("data-range");
          $$("[data-range]").forEach(b => b.setAttribute("aria-pressed", String(b.getAttribute("data-range") === state.statsRange)));
          renderStats();
          return;
        }

        if (btn.matches("[data-hm]")) {
          state.heatmapMetric = btn.getAttribute("data-hm");
          renderStats();
          return;
        }

        if (btn.matches("[data-resolve]")) {
          const tid = btn.getAttribute("data-resolve");
          const act = btn.getAttribute("data-action");
          const t = state.data.threads.find(x => x.id === tid);
          if (t) {
            t.state = act === "deny" ? "done" : "working";
            renderStatusAndCommander();
            renderNeedsYou();
            renderSidebar();
            renderProjects();
            renderRecent();
            syncCampus();
            showToast(act === "deny" ? `Denied: ${t.title}` : `Approved: ${t.title}`);
          }
          return;
        }

        if (btn.matches("[data-chief-mic]")) {
          state.voiceNote = "Listening… \"Ask Freddai to polish the office bar\"";
          renderStatusAndCommander();
          setTimeout(() => {
            state.voiceNote = "Sent to Master Chief";
            renderStatusAndCommander();
            showToast("Order dispatched to Master Chief");
            setTimeout(() => { state.voiceNote = ""; renderStatusAndCommander(); }, 3200);
          }, 1200);
          return;
        }

        if (btn.matches("[data-office-mute]")) {
          state.officeMuted = !state.officeMuted;
          btn.innerHTML = state.officeMuted ? ICONS.mute : ICONS.volume;
          btn.setAttribute("aria-pressed", String(!state.officeMuted));
          return;
        }

        if (btn.matches("[data-office-hidden]")) {
          state.officeHideHidden = !state.officeHideHidden;
          btn.innerHTML = state.officeHideHidden ? ICONS.eyeOff : ICONS.eye;
          return;
        }

        if (btn.matches("[data-office-expand]")) {
          state.officeExpanded = !state.officeExpanded;
          document.body.classList.toggle("office-expanded", state.officeExpanded);
          setTimeout(() => campus && campus.resize(), 180);
          return;
        }

        if (btn.matches("[data-toggle-sum]")) {
          const id = btn.getAttribute("data-toggle-sum");
          const s = state.data.summaries.find(x => x.id === id);
          if (s) { s.open = !s.open; renderSummaries(); }
          return;
        }

        if (btn.matches("[data-gen-sum]")) {
          const id = btn.getAttribute("data-gen-sum");
          const s = state.data.summaries.find(x => x.id === id);
          if (s) {
            s.open = true;
            s.meta = "generated just now by claude";
            if (!s.bullets) {
              s.bullets = [
                { proj: "LiveCase", text: "Shipped auth middleware hardening and cleared 4 integration flakes." },
                { proj: "Freddai", text: "Upgraded Campus animation loop and synced mobile draft persistence." },
              ];
            }
            renderSummaries();
            showToast(`Summary updated for ${s.label}`);
          }
          return;
        }

        if (btn.matches("[data-open-thread]")) {
          const t = state.data.threads.find(x => x.id === btn.getAttribute("data-open-thread"));
          if (t) showToast(`Open thread: ${t.title}`);
          return;
        }

        if (btn.matches("[data-open-board]")) {
          showToast(`Open board: ${btn.textContent.trim()}`);
          return;
        }

        if (btn.matches("[data-open-project]")) {
          const p = projectById(btn.getAttribute("data-open-project"));
          if (p) showToast(`Project sheet: ${p.name}`);
          return;
        }
      });

      const searchInput = $("[data-sb-search]");
      if (searchInput) {
        searchInput.addEventListener("input", (e) => {
          state.search = e.target.value;
          renderSidebar();
        });
      }

      // Respect system preference initially unless ?theme=dark|light is passed
      const params = new URLSearchParams(location.search);
      const forced = params.get("theme");
      const startDark = forced === "dark" || (forced !== "light" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
      if (startDark) {
        document.documentElement.setAttribute("data-theme", "dark");
        $$("[data-theme-label]").forEach(x => x.textContent = "Light");
        $$("[data-theme-icon]").forEach(x => x.innerHTML = ICONS.sun);
      } else {
        $$("[data-theme-label]").forEach(x => x.textContent = "Dark");
        $$("[data-theme-icon]").forEach(x => x.innerHTML = ICONS.moon);
      }

      renderAll();
      mountOffice();
      if (config && typeof config.onReady === "function") config.onReady({ state, campus });
    },
  };
})();
