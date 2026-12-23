/* Shared engine for the call-controls mockups: synthetic voice levels, state machine, colour blending, page shell. */
(function () {
  const Q = new URLSearchParams(location.search);
  const EMBED = Q.has("embed");
  const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches || Q.has("reduce");
  const STATES = ["listening", "hearing", "speaking", "muted", "error"];
  const NAMES = { listening: "Listening", hearing: "Hearing you", speaking: "Speaking", muted: "Muted", error: "Error" };
  const SECOND = {
    listening: "Go ahead, I'm listening",
    hearing: "Please check the quarterly numbers for the Q3 board deck and also tell me whether the forecast changed since last week",
    speaking: "Tap to interrupt",
    muted: "Your mic is off. Master Chief can't hear you",
    error: "Microphone access was revoked. Check System Settings",
  };
  // user = warm amber, agent = blue, matching the app's phase dots
  const PAL = {
    listening: { c1: [78, 194, 122], c2: [63, 184, 176] },
    hearing: { c1: [240, 176, 74], c2: [240, 122, 90] },
    speaking: { c1: [111, 168, 255], c2: [181, 154, 233] },
    muted: { c1: [118, 117, 127], c2: [84, 83, 93] },
    error: { c1: [229, 72, 77], c2: [194, 59, 74] },
  };
  const S = { state: STATES.includes(Q.get("state")) ? Q.get("state") : "listening", prev: "listening", speak: true, listen: false, auto: Q.get("auto") !== "0" };
  const col = { c1: PAL[S.state].c1.slice(), c2: PAL[S.state].c2.slice() };
  const N = 32;
  const sig = { level: 0, bands: new Float32Array(N), who: null };
  const insts = [];

  // ---------- icons (Lucide-style strokes) ----------
  const ICON = {
    mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/>',
    micOff: '<path d="M2 2l20 20"/><path d="M18.9 13.2A7 7 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.3V5a3 3 0 0 0-5.7-1.3"/><path d="M9 9v3a3 3 0 0 0 5.1 2.1"/><path d="M12 19v3"/>',
    speaker: '<path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/>',
    ear: '<path d="M6 8.5a6.5 6.5 0 1 1 13 0c0 6-6 6-6 10a3.5 3.5 0 1 1-7 0"/><path d="M15 8.5a2.5 2.5 0 0 0-5 0v1a2 2 0 1 1 0 4"/>',
    phoneOff: '<path d="M10.7 13.3a16 16 0 0 0 3.4 2.6l1.3-1.3a2 2 0 0 1 2.1-.5 13 13 0 0 0 2.8.7 2 2 0 0 1 1.7 2v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.4 19.4 0 0 1-3.3-2.7m-2.7-3.3A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7 13 13 0 0 0 .7 2.8 2 2 0 0 1-.5 2.1L8.1 9.9"/><path d="M22 2 2 22"/>',
    chev: '<path d="m6 9 6 6 6-6"/>',
  };
  const svg = (n, extra = "") => `<svg viewBox="0 0 24 24" aria-hidden="true" ${extra}>${ICON[n]}</svg>`;
  const H = {
    svg,
    label: (cls = "") => `<span class="stack lbl ${cls}" role="status">${STATES.map(s => `<span data-show="${s}">${NAMES[s]}</span>`).join("")}</span>`,
    time: (cls = "") => `<time class="time ${cls}" data-time aria-label="Call duration">1:08</time>`,
    secondary: () => `<div class="sec" aria-live="polite">${STATES.map(s => `<p data-show="${s}">${SECOND[s]}</p>`).join("")}</div>`,
    mute: () => `<button type="button" class="cbtn mute" data-act="mute" data-tip="Mute" aria-label="Mute" aria-pressed="false">${svg("mic", 'class="on"')}${svg("micOff", 'class="off"')}</button>`,
    speak: () => `<button type="button" class="cbtn speak" data-act="speak" data-tip="Speak replies" aria-label="Speak replies" aria-pressed="true">${svg("speaker")}</button>`,
    listen: () => `<button type="button" class="cbtn listen" data-act="listen" data-tip="Just listen" aria-label="Just listen" aria-pressed="false">${svg("ear")}</button>`,
    end: () => `<button type="button" class="cbtn end" data-act="end" data-tip="End call" aria-label="End call">${svg("phoneOff")}</button>`,
    picker: ctx => ctx.compact ? "" : `<div class="picker"><button type="button" aria-label="Model">Normal ${svg("chev", 'width="14" height="14" style="width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2"')}</button></div>`,
    buttons: ctx => `<div class="btns">${H.picker(ctx)}${H.mute()}${H.speak()}${H.listen()}${H.end()}</div>`,
  };

  // ---------- canvas helper ----------
  function fit(c) {
    const o = { ctx: c.getContext("2d"), w: 0, h: 0 };
    const rs = () => { const dpr = Math.min(2, window.devicePixelRatio || 1); o.w = c.clientWidth; o.h = c.clientHeight; c.width = Math.round(o.w * dpr); c.height = Math.round(o.h * dpr); o.ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
    new ResizeObserver(rs).observe(c); rs();
    return o;
  }
  const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
  const mix = (a, b, k = .5) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

  // ---------- synthetic voice: bursts of syllables separated by pauses ----------
  let seed = 7; const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const rr = (a, b) => a + (b - a) * rnd();
  const voices = {
    user: { mode: "pause", until: 0, t0: 0, amp: 0, rate: 5, env: 0, depth: 1 },
    agent: { mode: "pause", until: 0, t0: 0, amp: 0, rate: 4, env: 0, depth: .5 },
  };
  function voice(kind, now, dt) {
    const v = voices[kind];
    if (now > v.until) {
      if (v.mode === "burst") { v.mode = "pause"; v.until = now + (kind === "user" ? rr(.35, .85) : rr(.25, .6)); }
      else { v.mode = "burst"; v.t0 = now; v.until = now + (kind === "user" ? rr(1, 2.1) : rr(1.6, 3)); v.amp = rr(.6, 1); v.rate = kind === "user" ? rr(4, 6.5) : rr(3, 4.6); }
    }
    let target = .02;
    if (v.mode === "burst") {
      const x = (now - v.t0) * v.rate;
      const syl = Math.pow(Math.abs(Math.sin(Math.PI * x)), 1.2);
      const swell = .55 + .45 * Math.pow(Math.sin(now * 1.7 + v.amp * 5), 2);
      target = v.amp * (1 - v.depth + v.depth * syl) * swell;
    }
    v.env += (target - v.env) * Math.min(1, dt * (target > v.env ? 16 : 6));
    return v.env;
  }
  let T = 0;
  function stepSignal(dt) {
    const st = S.state; const who = st === "hearing" ? "user" : st === "speaking" ? "agent" : null;
    let target = 0;
    if (REDUCED) target = st === "hearing" ? .55 : st === "speaking" ? .5 : st === "listening" ? .06 : 0;
    else if (who) target = voice(who, T, dt);
    else if (st === "listening") target = .05 + .025 * Math.sin(T * 1.7);
    const up = target > sig.level;
    sig.level += (target - sig.level) * (1 - Math.exp(-dt * (up ? 22 : 8)));
    sig.who = who;
    for (let i = 0; i < N; i++) {
      const u = i / (N - 1);
      const shape = who === "agent" ? .25 + .8 * Math.exp(-Math.pow((u - .32) / .4, 2)) : .22 + .85 * Math.exp(-u * 1.7);
      const n = REDUCED ? .7 : .55 + .45 * Math.sin(T * (2.2 + .37 * i) + i * 1.7) * Math.sin(T * (1.1 + .21 * i) + i);
      let tb = sig.level * shape * (.45 + 1 * Math.max(0, n)) * 1.15;
      if (st === "listening") tb = sig.level * (.7 + .3 * Math.sin(T * 1.3 + i * .5)) * 1.1;
      tb = Math.min(1, tb);
      sig.bands[i] += (tb - sig.bands[i]) * (1 - Math.exp(-dt * (tb > sig.bands[i] ? 26 : 10)));
    }
  }
  function stepColor(dt) {
    const p = PAL[S.state]; const k = 1 - Math.exp(-dt * 6);
    for (const key of ["c1", "c2"]) for (let i = 0; i < 3; i++) col[key][i] += (p[key][i] - col[key][i]) * k;
  }

  // ---------- state ----------
  function setState(s) {
    if (!STATES.includes(s)) return;
    S.state = s;
    for (const i of insts) {
      i.root.dataset.state = s;
      const m = i.root.querySelector(".cbtn.mute");
      if (m) { const on = s === "muted"; m.setAttribute("aria-pressed", String(on)); m.dataset.tip = on ? "Unmute" : "Mute"; m.setAttribute("aria-label", on ? "Unmute" : "Mute"); }
    }
    document.querySelectorAll(".switcher button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.s === s)));
    parent !== window && parent.postMessage({ type: "state", state: s }, "*");
  }
  function onAct(act) {
    S.auto = false;
    if (act === "mute") { if (S.state === "muted") setState(S.prev); else { S.prev = S.state === "error" ? "listening" : S.state; setState("muted"); } }
    if (act === "speak") S.speak = !S.speak;
    if (act === "listen") S.listen = !S.listen;
    for (const i of insts) {
      i.root.querySelector(".speak")?.setAttribute("aria-pressed", String(S.speak));
      i.root.querySelector(".listen")?.setAttribute("aria-pressed", String(S.listen));
    }
  }
  let elapsed = 68; const fmt = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  setInterval(() => { elapsed++; document.querySelectorAll("[data-time]").forEach(e => { e.textContent = fmt(elapsed); }); }, 1000);
  let cycleI = Math.max(0, STATES.indexOf(S.state));
  setInterval(() => { if (S.auto) { cycleI = (cycleI + 1) % STATES.length; setState(STATES[cycleI]); } }, 3000);

  let last = performance.now();
  function loop(now) {
    const dt = Math.min(.05, (now - last) / 1000); last = now; T += dt;
    stepSignal(dt); stepColor(dt);
    const f = { t: REDUCED ? 0 : T, dt, sig, col, state: S.state, reduced: REDUCED, mix: mix(col.c1, col.c2) };
    const v1 = col.c1.map(Math.round).join(","), v2 = col.c2.map(Math.round).join(",");
    for (const i of insts) { i.root.style.setProperty("--c1", v1); i.root.style.setProperty("--c2", v2); i.root.style.setProperty("--lvl", sig.level.toFixed(3)); i.draw && i.draw(f); }
    requestAnimationFrame(loop);
  }

  // ---------- page shell ----------
  const MSGS = {
    desktop: `<div class="msg-u">Can you check the quarterly numbers for the Q3 board deck?</div>
      <div class="msg-a"><small>Read Q3-board-deck.xlsx</small><br>Q3 revenue is up 12% on Q2, with margin steady at 41%. The forecast moved slightly: next quarter is now 3% lower than last week's number, mostly from the delayed Berlin rollout.</div>
      <div class="msg-u">Okay. I'll talk it through with you.</div>`,
    phone: `<div class="msg-u">Check the Q3 board deck numbers</div>
      <div class="msg-a">Q3 revenue is up 12% on Q2, margin steady at 41%. Forecast is 3% lower than last week.</div>`,
  };
  const VARIANTS = [["v1.html", "Orb"], ["v2.html", "Ribbon"], ["v3.html", "Halo"], ["v4.html", "Island"], ["v5.html", "Dot matrix"]];
  function page(v) {
    document.title = `Call controls · ${v.title}`;
    document.body.classList.toggle("embed", EMBED);
    const app = document.getElementById("app");
    const desktop = `<section class="win" id="desktop"><div class="win-bar"><i></i><i></i><i></i><b>Board prep</b><span>· Master Chief</span></div><div class="thread">${MSGS.desktop}</div><div class="slot"><div class="call-host" data-compact="0"></div></div></section>`;
    const phone = `<section class="phone" id="phone"><div class="phone-top"><span>9:41</span><span class="isl"></span><span>5G</span></div><div class="thread">${MSGS.phone}</div><div class="slot"><div class="call-host" data-compact="1"></div></div><div class="phone-home"><i></i></div></section>`;
    if (EMBED) app.innerHTML = `<div class="stage">${desktop}</div>`;
    else {
      const nav = VARIANTS.map(([h, n], i) => `<a href="${h}" ${v.id === i + 1 ? "aria-current=page" : ""}>${i + 1} ${n}</a>`).join("");
      app.innerHTML = `<header class="page-head"><div><h1>${v.id}. ${v.title}</h1><p>${v.blurb}</p></div><nav class="nav"><a href="index.html">Index</a>${nav}</nav>
        <div class="switcher" role="group" aria-label="Call state">${STATES.map(s => `<button type="button" data-s="${s}" aria-pressed="false">${NAMES[s]}</button>`).join("")}</div></header>
        <div class="stage"><div><p class="cap">macOS thread, 720px column</p>${desktop}</div><div><p class="cap">iPhone, 390px</p>${phone}</div></div>`;
      document.querySelectorAll(".switcher button").forEach(b => b.addEventListener("click", () => { S.auto = false; setState(b.dataset.s); }));
    }
    document.querySelectorAll(".call-host").forEach(host => {
      const compact = host.dataset.compact === "1";
      host.className = `call v${v.id}${compact ? " compact" : ""}`;
      host.dataset.state = S.state;
      host.innerHTML = v.html({ compact });
      host.addEventListener("click", e => { const b = e.target.closest("[data-act]"); if (b) onAct(b.dataset.act); });
      insts.push({ root: host, draw: v.setup ? v.setup(host, { compact }) : null });
    });
    setState(S.state);
    if (EMBED) { const post = () => parent.postMessage({ type: "h", id: v.id, h: document.getElementById("desktop").offsetHeight }, "*"); new ResizeObserver(post).observe(document.getElementById("desktop")); post(); }
    requestAnimationFrame(loop);
  }
  window.CallDemo = { page, H, fit, rgba, mix, sig, S, N, STATES, setState, REDUCED };
})();
