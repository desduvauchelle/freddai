/* Builds the dashboard DOM (same elements, order and copy in every variant) and mounts the real Campus renderer. */
(function () {
  var A = window.DS_ASSETS;
  var S = function (w, d, extra) { return '<svg width="' + w + '" height="' + w + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (extra || 1.8) + '" stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>'; };
  var I = {
    phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8.1 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/>',
    video: '<rect x="2" y="6" width="13" height="12" rx="2"/><path d="m22 8-5 3.5L22 15z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
    sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
    mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    arrowdown: '<path d="M12 5v14M5 12l7 7 7-7"/>',
    ext: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3"/>',
    doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h6"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    pin: '<path d="M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3z"/>',
    chev: '<path d="m9 6 6 6-6 6"/>'
  };
  var pinSvg = function (n) { return S(n, I.pin, 1.7); };
  var e = function (s) { return s; };

  /* ---------- data ---------- */
  var PROJ = [
    { id: "p1", ink: "#b5611a", glow: "#ffa35c", name: "FREDDAI", color: "#d9812f", camp: "#c9834a" },
    { id: "p2", ink: "#3f7d52", glow: "#8fe0a8", name: "TALLY-STUDIO", color: "#8fb98f", camp: "#4f8a73" },
    { id: "p3", ink: "#2b3a9d", glow: "#8a98ff", name: "LIVECASEPLUS-SERVER", color: "#2b3a9d", camp: "#2f3fa8" },
    { id: "p4", ink: "#3f7d52", glow: "#8fe0a8", name: "RECURSIVE-ENGINE", color: "#8fb98f", camp: "#6fa078" },
    { id: "p5", ink: "#a0507f", glow: "#f0a6cf", name: "RECURSIVE-SALES", color: "#c9a0b8", camp: "#a77fa3" },
    { id: "p6", ink: "#6a55d0", glow: "#b4a5ff", name: "LC - AGENT", color: "#8f7de6", camp: "#8f7de6" },
    { id: "p7", ink: "#2f7a68", glow: "#7fe0c4", name: "LIVECASE-SKILL-CO-AUTHORING", color: "#9fc4a0", camp: "#4a8c79" },
    { id: "p8", ink: "#8a6540", glow: "#e0b98f", name: "PERSONAL AGENT HOME", color: "#a8896a", camp: "#9b7a68" },
    { id: "p9", ink: "#b8382a", glow: "#ff7a66", name: "AI-JUICING-SKILLS", color: "#cd513c", camp: "#c0463b" },
    { id: "p10", ink: "#a8472f", glow: "#ff8a6e", name: "AI JUICING", color: "#c26a52", camp: "#b3483f" },
    { id: "p11", ink: "#2c7a95", glow: "#6fd0ee", name: "PAST FATHER, FUTURE CHILD", color: "#4f9fb7", camp: "#3f93b0" }
  ];
  var TH = [];
  [["p1", "working", 4]].forEach(function (x) { for (var i = 0; i < x[2]; i++) TH.push({ id: "w" + i, projectId: x[0], title: "Agent thread " + i, state: x[1] }); });
  var pv = function (p) { return '--ac:' + p.color + ';--pi:' + p.ink + ';--pg:' + p.glow; };
  var findProj = function (n) { n = n.replace(/\.+$/, ''); for (var i = 0; i < PROJ.length; i++) if (PROJ[i].name.indexOf(n) === 0) return PROJ[i]; return PROJ[0]; };
  var INIT = { p1: "FR", p2: "TS", p3: "LS", p6: "LA", p7: "LC", p9: "AJ" };
  var SCHED = [{ id: "s1", name: "Morning inbox triage", dueAt: Date.now() + 1.5 * 3600e3 }, { id: "s2", name: "Weekly digest", dueAt: Date.now() + 26 * 3600e3 }];

  var OV = [
    ["Backlinks for client SEO", "RECURSIVE-ENGINE", "#a9cfa9", 1], ["Sales funnel and content generation plan", "LC - AGENT", "#b9a4ef", 0],
    ["Lucy's Lead sourcing loop", "RECURSIVE-ENGINE", "#a9cfa9", 1], ["RS - Client accesibility", "RECURSIVE-SALES", "#e7a8c0", 1],
    ["Melodic house beats with AI", "PERSONAL AGENT ...", "#dba579", 1], ["LiveCase pending bug reports", "LIVECASEPLUS-SE...", "#3a3fa6", 0],
    ["Automation failure emails triage", "RECURSIVE-ENGINE", "#a9cfa9", 1], ["Bidirectional agent communication for Lucy", "RECURSIVE-ENGINE", "#a9cfa9", 0],
    ["David's LinkedIn Pattern for Lucy", "RECURSIVE-ENGINE", "#a9cfa9", 0], ["LinkedIn Lead Nurturing Automation Pilot", "RECURSIVE-SALES", "#e7a8c0", 0],
    ["Use computer control to make one settings chang...", "LIVECASEPLUS-SE...", "#3a3fa6", 0], ["Ardia CLI recursive profile tasks", "RECURSIVE-ENGINE", "#a9cfa9", 0],
    ["I want a plan for a full ad...", "RECURSIVE-ENGINE", "#a9cfa9", 0],
    ["Blog post performance in search and AI", "LC - AGENT", "#b9a4ef", 0], ["Pending commit and push status", "LIVECASEPLUS-SE...", "#3a3fa6", 0],
    ["Daily LiveCase Author Discovery", "LC - AGENT", "#b9a4ef", 0], ["Lucy Ivey contact group", "LC - AGENT", "#b9a4ef", 0],
    ["Board widget Tailwind theming", "FREDDAI", "#dba579", 0], ["Tally iPhone agent composer", "TALLY-STUDIO", "#a9cfa9", 0],
    ["Commit, push, and monitor CI", "AI-JUICING-SKILLS", "#d9806c", 0], ["Accessibility check skill", "AI-JUICING-SKILLS", "#d9806c", 0]
  ];

  var SEC = [
    { label: "LIVECASE", cards: [
      { p: PROJ[2], rows: [["LiveCase pending bug reports", 1], ["Use computer control to make one settings cha…", 1], ["Pending commit and push status"], ["GitHub Actions CI test failures"], ["LiveCase video-avatar HeyGen status and prod t…"], ["LiveCase MCP custom voice design"], ["LiveCase Meet pending bug reports"], ["Compress Oversized Non-Catalogue Images"], ["Homepage business markup website URL"], ["Live case MCP skills usage"]] },
      { p: PROJ[5], chip: "LiveCase growth status", rows: [["Sales funnel and content generation plan", 1], ["Blog post performance in search and AI", 1], ["Life case growth status board layout"], ["Daily LiveCase Author Discovery"], ["Daily LiveCase Author Discovery"], ["Hershey's and the Open Letter sample"], ["Lucy Ivey contact group"], ["Daily LiveCase Author Discovery"], ["Daily LiveCase Author Discovery"], ["Lucy pending follow-ups for livecase"]] },
      { p: PROJ[6], rows: [["Defining beauty in AI systems"], ["Live Case Autopilot skill"], ["LiveCase Skill Setup Video Outline"], ["Commit and push changes"], ["Version number for authoring scale"], ["Local skill installation version check"], ["Markdown color support"], ["For this scoring, we kind of stop the…"], ["README visual tree hierarchy"], ["Verbose step-by-step skill mode"]] }
    ] },
    { label: "AI JUICING", cards: [
      { p: PROJ[0], rows: [["Board widget Tailwind theming"], ["Paginated chat history loading"], ["New dashboard iOS toggle"], ["Commit, push, and monitor CI"], ["Board feature as dashboard widget"], ["Phone call button placement"], ["Schoentel processed thread card"], ["Dashboard card density review"], ["Sync status banner copy"], ["Notification sound picker"]] },
      { p: PROJ[1], rows: [["Chat screen sidebar icon removal"], ["Tally iPhone agent composer"], ["YouTube video et7RF_11qC0"], ["Preview not loading on iOS and iPad"], ["Verify Renamed Project Paths"], ["Video review feedback widget in chat"], ["Camera settings and post-production workflow"], ["Export presets for shorts"], ["Thumbnail A/B notes"], ["Onboarding checklist wording"]] },
      { p: PROJ[8], rows: [["Video-to-Prompt Skill Installation Readiness"], ["Commit, push, and monitor CI"], ["Symlinking repo skills to Freddy"], ["Accessibility check skill"], ["AI Juicing Skills Repository Setup"]] }
    ] }
  ];

  var USAGE = [["Codex · LC", "97% left · 6 days"], ["Claude · LC", "100% left · 6 days"], ["Codex · RS", "100% left · 29 days"], ["Claude · RS Luc", "67% left · 4 days"], ["Copilot · LC", "Premium requests 99% left · 21 days"], ["Ollama · Ollama", "Unlimited"], ["openrouter · OpenRouter", "Pay per use"], ["Antigravity · G", "89% left · 6 days"]];

  /* ---------- markup ---------- */
  var ext = S(12, I.ext, 1.7);
  var micS = S(11, I.mic, 1.9);
  var h = "";
  h += '<div class="shell">';
  h += '<div class="titlebar"><div class="lights"><i></i><i></i><i></i></div>' +
    '<div class="apptab"><img src="' + A.tab1 + '" alt=""><span>fredd<em>ai</em></span></div>' +
    '<span class="tabicon"><img src="' + A.tab2 + '" alt=""></span><span class="tabicon" style="margin-left:18px"><img src="' + A.tab3 + '" alt=""></span>' +
    '<div class="tb-right"><span class="stat">74 today</span><span class="vdiv"></span><span class="stat">1,655 lifetime</span>' +
    '<span class="ico search">' + S(18, I.search, 1.6) + '</span><span class="ico badge">' + S(18, I.bell, 1.6) + '<b>9+</b></span>' +
    '<div class="grp"><span>' + S(16, I.phone, 1.7) + '</span><span>' + S(16, I.video, 1.7) + '</span><span>' + S(16, I.plus, 1.7) + '</span></div>' +
    '<span class="ico sl">' + S(18, I.sliders, 1.6) + '</span><span class="ico">' + S(18, I.gear, 1.6) + '</span></div></div>';

  h += '<div class="cols">';
  /* left */
  h += '<section class="left"><div class="lhead"><div class="avrow"><img src="' + A.av + '" alt="Freddie"><span class="callbtn">' + S(14, I.phone, 1.8) + '</span></div>' +
    '<div class="lname">Freddie</div><div class="lstat">13 needs you · 0 running · 3 done</div></div>';
  h += '<div class="chat"><div class="chat-scroll" id="chat">';
  h += '<div class="msg u"><div>Can GPT-Live run the phone call for Freddai, and what would it need on our side?</div></div>';
  h += '<div class="msg a"><p>Yes, it can. GPT-Live is OpenAI’s realtime voice model, and a call needs three pieces: a browser or phone client, a short-lived session token, and a backend you trust.</p></div>';
  h += '<div class="msg a"><p>trusted backend manages the API credentials and any tools or actions. OpenAI documents WebRTC for browser, mobile and server connections, plus WebSockets and phone-call integrations. There’s also an <a href="#">official sample app' + ext + '</a> .</p>' +
    '<p>For Freddai, GPT-Live looks especially relevant because it can handle the live conversation while delegating deeper work to a separate backend agent. That could let Freddai keep its existing task workflow while using OpenAI’s voice model for the call. (<a href="#">Voice-agent architecture guide' + ext + '</a> )</p></div>';
  h += '<div class="msg u"><div>through the terminal so I can use my subscription and not an API. Is that an option or not?</div></div>';
  h += '<div class="msg a"><p>No, not for a custom live-voice app. GPT-Live needs an API connection, so using a terminal or signing in with your ChatGPT subscription won’t turn it into subscription-billed voice access.</p>' +
    '<p>OpenAI does let some eligible ChatGPT Pro and Business subscribers claim credits for API use. Those credits can cover GPT-Live, but the app is still using the API, with its own limits and billing account. <a href="#">GPT-Live setup' + ext + '</a> &nbsp;· <a href="#">API credits for subscribers' + ext + '</a></p>' +
    '<p>A ChatGPT subscription can also authorize certain participating tools to use included ChatGPT allowance, but that isn’t a general-purpose live voice API for any app. <a href="#">ChatGPT Plus details' + ext + '</a></p></div>';
  h += '<div class="msg u"><div>' + micS + 'Hey, how you doing?</div></div>';
  h += '<div class="msg a"><p>I’m doing well, thanks! How are you?</p></div>';
  h += '<div class="msg tool"><div>' + S(11, I.chev, 2) + 'Tool activity · 12 calls</div></div>';
  h += '<div class="msg a"><p>The reserved status line is in place, and the timer was changed to centered. The centering wasn’t verified afterward, and this thread has used both retries. Would you like a fresh thread to verify it? <span class="chipinline">Call composer thread<i></i></span></p></div>';
  h += '<div class="msg u"><div>/compact</div></div>';
  h += '<div class="msg a who">Freddai</div>';
  h += '<div class="msg a"><p>Conversation compacted.</p></div>';
  h += '<div class="msg tool"><div>' + S(11, I.chev, 2) + 'Tool activity · 9 calls</div></div>';
  h += '<div class="msg u"><div>' + micS + 'Hey buddy, so</div></div>';
  h += '<div class="msg a"><p>Hey! What can I do for you?</p></div>';
  h += '</div><button class="scrolldown" aria-label="Scroll to latest">' + S(15, I.arrowdown, 1.8) + '</button></div>';
  h += '<div class="composer"><div class="ph">Message your agent…</div><div class="crow"><span class="cb">' + S(18, I.plus, 1.7) + '</span><span class="cb">' + S(15, I.shield, 1.7) + '</span><span class="sp"></span>' +
    '<span class="modelchip"><b>Codex · LC</b> · Fast' + S(12, I.down, 2) + '</span><span class="micbtn">' + S(15, I.mic, 1.9) + '</span></div></div></section>';

  /* right */
  h += '<div class="rightwrap"><main class="right" id="right"><div class="toprow"><div class="campus" id="stage"></div><div class="ovwrap">';
  h += '<div class="overview"><div class="ov-head"><b>Overview · Pinned &amp; running</b><span>21 threads</span></div><div class="ov-list">';
  OV.forEach(function (r) {
    h += '<div class="ov-row"><i class="dot' + (r[3] ? ' b' : '') + '"></i><span class="t">' + r[0] + '</span><span class="ppill" data-p="' + findProj(r[1]).id + '" style="' + pv(findProj(r[1])) + '"><i></i>' + r[1] + '</span><span class="pinbtn">' + S(13, I.pin, 1.9) + '</span></div>';
  });
  h += '</div></div></div></div><div class="grab"></div>';
  h += '<div class="snaprow"><div class="snap"><span class="si">' + S(13, I.doc, 1.6) + '</span><div><b>Snapshot</b><span>Updated 56 minutes ago</span></div></div><span class="gridbtn">' + S(16, I.grid, 1.6) + '</span></div>';
  h += '<div class="filterrow"><div class="seg"><span class="on">By project</span><span>Overview</span></div><div class="filters">' +
    '<span class="sel w1">All workspaces' + S(12, I.down, 1.8) + '</span><span class="sel w2">All projects' + S(12, I.down, 1.8) + '</span><span class="sel w3"><span><span class="lime">Claude · RS Luc</span> · Fast</span>' + S(12, I.down, 1.8) + '</span></div></div>';
  SEC.forEach(function (sec) {
    h += '<section class="section"><div class="slabel">' + sec.label + '</div><div class="cards">';
    sec.cards.forEach(function (c) {
      h += '<article class="pcard" data-p="' + c.p.id + '" data-n="' + c.rows.length + '" style="' + pv(c.p) + '"><div class="pc-head" data-n="' + c.rows.length + '"><span class="pn"><i class="sw">' + (INIT[c.p.id] || "") + '</i><span class="nm">' + c.p.name + '</span></span><span class="dots"><i></i><i></i><i></i></span></div>' +
        '<div class="pc-actions"><span class="ab">' + S(16, I.plus, 1.6) + '</span><span class="ab">' + S(16, I.camera, 1.6) + '</span><span class="ab">' + S(16, I.mic, 1.6) + '</span></div><div class="rows">';
      c.rows.forEach(function (r) { h += '<div class="prow"><i class="dot"></i><span class="t">' + r[0] + '</span><span class="pin' + (r[1] ? ' on' : '') + '">' + (r[1] ? S(11, I.pin, 2) : pinSvg(11)) + '</span></div>'; });
      h += '</div>' + (c.chip ? '<div class="chiprow"><span class="docchip">' + S(13, I.doc, 1.6) + c.chip + '</span></div>' : '') + '</article>';
    });
    h += '</div></section>';
  });
  h += '</main><i class="fakebar" id="fakebar"></i></div></div>';
  h += '<footer class="usage">';
  USAGE.forEach(function (u, i) { h += '<div class="usg"><img src="' + A["u" + (i + 1)] + '" alt=""><div><b>' + u[0] + '</b><span>' + u[1] + '</span></div></div>'; });
  h += '</footer></div>';
  document.getElementById("app").innerHTML = h;

  var chat = document.getElementById("chat");
  var toBottom = function () { var o = parseInt(getComputedStyle(chat).getPropertyValue('--scroll-off'), 10); chat.scrollTop = chat.scrollHeight - chat.clientHeight - (isNaN(o) ? 46 : o); };
  toBottom(); addEventListener("resize", toBottom);
  var right = document.getElementById("right"), fb = document.getElementById("fakebar");
  var bar = function () { var ch = right.clientHeight, sh = right.scrollHeight, th = Math.max(40, (ch - 12) * ch / sh); fb.style.height = th + "px"; fb.style.top = (6 + right.scrollTop * (ch - 12 - th) / Math.max(1, sh - ch)) + "px"; };
  right.addEventListener("scroll", bar); addEventListener("resize", bar); bar(); setTimeout(bar, 300);

  /* optional friendly casing (body.nice): project names / section labels / pills rendered in normal case, same words */
  if (document.body.classList.contains("nice")) {
    var DICT = { LIVECASEPLUS: "LiveCasePlus", LIVECASE: "LiveCase", AI: "AI", LC: "LC" };
    var nice = function (str) {
      return str.split(/([\s-]+)/).map(function (t) {
        if (!t || /^[\s-]+$/.test(t)) return t;
        var u = t.toUpperCase();
        return DICT[u] || (t.charAt(0) + t.slice(1).toLowerCase());
      }).join("");
    };
    Array.prototype.forEach.call(document.querySelectorAll(".nm,.slabel"), function (n) { n.textContent = nice(n.textContent); });
    Array.prototype.forEach.call(document.querySelectorAll(".ppill"), function (n) { var t = n.lastChild; t.textContent = nice(t.textContent); });
  }

  /* real Classic office renderer (packages/app/src/office), bundled in office.js */
  var stage = document.getElementById("stage");
  FreddaiOffice.mount(stage);
})();
