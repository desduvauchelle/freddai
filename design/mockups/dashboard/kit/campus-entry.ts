// Vanilla wrapper around the REAL Campus renderer (draw.ts / layout.ts / sim.ts). No React, no storage access.
import { drawScene, type SceneOut, type SceneProject } from "../../../../packages/app/src/office7/draw";
import { applyCamera, chooseLayout, fitView, pickOrientation, proj, type Orientation } from "../../../../packages/app/src/office7/layout";
import { CampusSim } from "../../../../packages/app/src/office7/sim";
import { shrineEntries, dueLabel } from "../../../../packages/app/src/office7/shrine";

type P = { id: string; name: string; color: string };
type T = { id: string; projectId: string; title: string; state: string };
type S = { id: string; name: string; dueAt: number };
const LABEL: Record<string, string> = { working: "Working", "needs-you": "Needs you", review: "Ready for review", done: "Done", failed: "Failed", idle: "Idle", starting: "Starting" };
const CUE: Record<string, string> = { working: "...", "needs-you": "?", review: "R", done: "✓", failed: "!", idle: "z", starting: "…" };
const hash = (s: string) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const PAD = 8, MIN_FRAME_MS = 33;

function mount(el: HTMLElement, opts: any = {}) {
  let projects: P[] = opts.projects || [], threads: T[] = opts.threads || [], schedules: S[] = opts.schedules || [];
  const interactive = opts.interactive !== false;
  const mq = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  let reduced = !!mq?.matches;
  const onMq = () => { reduced = !!mq!.matches; dirty = true; };
  mq?.addEventListener?.("change", onMq);
  if (getComputedStyle(el).position === "static") el.style.position = "relative";
  el.style.overflow = "hidden"; el.style.background = "#cdeef7";
  const cv = document.createElement("canvas");
  cv.style.cssText = "display:block;position:absolute;left:0;top:0;touch-action:none;";
  el.appendChild(cv);
  const tipEl = document.createElement("div");
  tipEl.setAttribute("role", "tooltip");
  tipEl.style.cssText = "position:absolute;z-index:4;pointer-events:none;display:none;flex-direction:column;gap:1px;max-width:240px;padding:6px 10px;background:var(--card,#fff);border:1px solid var(--border,#d8d8e0);border-radius:8px;color:var(--fg,#24242a);font:12px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;box-shadow:0 6px 18px #0006;";
  el.appendChild(tipEl);

  const sim = new CampusSim();
  const firstSeen = new Map<string, number>();
  let w = 0, h = 0, dpr = 1, orientation: Orientation = "landscape", fixed: Orientation | "auto" = opts.orientation || "auto";
  let selected: string | null = null, hovered: string | null = null, dirty = true;
  let out: SceneOut = { agents: [], buildings: [], signs: [] };
  let lastView: any = null, lastLayout: any = null;
  const t0 = performance.now(); let lastNow = t0;

  const scene = (): SceneProject[] => projects.map(p => ({
    id: p.id, name: p.name, color: p.color,
    agents: threads.filter(t => t.projectId === p.id).map((t, i) => {
      if (!firstSeen.has(t.id)) firstSeen.set(t.id, Date.now() - i);
      return { id: `agent:${t.id}`, threadId: t.id, title: t.title, projectId: p.id, projectName: p.name, projectColor: p.color, state: t.state as any, place: "desk" as const, updated: firstSeen.get(t.id)!, stateLabel: LABEL[t.state] || t.state, cue: CUE[t.state] || "", variant: hash(t.id) % 4, tag: null };
    }),
  }));
  let sceneData = scene();
  const sched = () => schedules.map(s => ({ id: s.id, name: s.name, project: "", next_due: s.dueAt, enabled: true }));

  function measure() {
    const r = el.getBoundingClientRect();
    w = Math.round(r.width); h = Math.round(r.height);
    dpr = Math.min(2, window.devicePixelRatio || 1);
    orientation = fixed === "auto" ? pickOrientation(w, h, orientation) : fixed;
    dirty = true;
  }
  function draw() {
    if (!w || !h) return;
    const px = Math.round(w * dpr), py = Math.round(h * dpr);
    if (cv.width !== px || cv.height !== py) { cv.width = px; cv.height = py; cv.style.width = w + "px"; cv.style.height = h + "px"; }
    const ctx = cv.getContext("2d"); if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const { layout } = chooseLayout(sceneData.length, orientation, w, h, PAD);
    const view = applyCamera(fitView(layout, w, h, PAD), { zoom: 1, panX: 0, panY: 0 }, w, h);
    const now = performance.now(), t = reduced ? 0 : (now - t0) / 1000;
    sim.sync(layout, sceneData, reduced);
    if (!reduced) sim.step((now - lastNow) / 1000);
    lastNow = now;
    out = drawScene(ctx, { w, h, view, layout, projects: sceneData, sim, t, reduced, selected, hovered, schedules: sched(), now: Date.now() });
    lastView = view; lastLayout = layout; dirty = false;
  }
  let raf = 0, last = -Infinity, alive = true;
  const frame = (now: number) => {
    raf = requestAnimationFrame(frame);
    if (document.hidden) return;
    if (reduced ? dirty : now - last >= MIN_FRAME_MS) { draw(); last = now; }
  };
  const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { measure(); draw(); });
  ro?.observe(el);
  measure(); draw(); raf = requestAnimationFrame(frame);

  const local = (e: MouseEvent) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const hit = (x: number, y: number): { agent?: any; projectId?: string; shrine?: boolean } => {
    let best: any = null;
    for (const a of out.agents) { const d = Math.hypot(a.x - x, a.y - y); if (d <= a.r && (!best || d < best.d)) best = { d, a: a.agent }; }
    if (best) return { agent: best.a };
    const sh = out.shrine; if (sh && x >= sh.x && x <= sh.x + sh.w && y >= sh.y && y <= sh.y + sh.h) return { shrine: true };
    for (const s of out.signs) if (x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h) return { projectId: s.id };
    for (let i = out.buildings.length - 1; i >= 0; i--) { const b = out.buildings[i]!; if (x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1) return { projectId: b.id }; }
    return {};
  };
  const showTip = (e: MouseEvent, lines: string[], dot?: string) => {
    const r = el.getBoundingClientRect();
    tipEl.innerHTML = ""; lines.forEach((l, i) => { const d = document.createElement(i ? "span" : "b"); if (i && dot && i === 1) { const k = document.createElement("i"); k.style.cssText = `display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;background:${dot}`; d.appendChild(k); } d.appendChild(document.createTextNode(l)); if (i) d.style.color = "var(--muted,#62626d)"; tipEl.appendChild(d); });
    tipEl.style.display = "flex"; tipEl.style.left = Math.min(e.clientX - r.left + 12, Math.max(0, w - 200)) + "px"; tipEl.style.top = (e.clientY - r.top + 14) + "px";
  };
  const onMove = (e: MouseEvent) => {
    const p = local(e), k = hit(p.x, p.y);
    if (k.agent) { showTip(e, [k.agent.title, k.agent.projectName, k.agent.stateLabel], k.agent.projectColor); hovered = null; cv.style.cursor = "pointer"; }
    else if (k.projectId) { const pr = sceneData.find(q => q.id === k.projectId); const n = pr ? pr.agents.length : 0; showTip(e, [pr?.name || "", n ? `${n} thread${n === 1 ? "" : "s"}` : "Quiet"]); hovered = k.projectId; cv.style.cursor = "pointer"; }
    else if (k.shrine) { const en = shrineEntries(sched() as any), f = en[0]; showTip(e, ["Clock shrine", f ? `Next: ${f.name} · ${dueLabel(f.next_due, Date.now())}` : "No schedules"]); hovered = null; cv.style.cursor = "default"; }
    else { tipEl.style.display = "none"; hovered = null; cv.style.cursor = "default"; }
    dirty = true;
  };
  const onLeave = () => { tipEl.style.display = "none"; hovered = null; dirty = true; };
  const onClick = (e: MouseEvent) => {
    const p = local(e), k = hit(p.x, p.y);
    if (k.agent) opts.onOpenThread?.(k.agent.threadId);
    else if (k.projectId) { selected = selected === k.projectId ? null : k.projectId; dirty = true; opts.onSelectProject?.(k.projectId); }
  };
  if (interactive) { cv.addEventListener("pointermove", onMove); cv.addEventListener("pointerleave", onLeave); cv.addEventListener("click", onClick); }

  const anchor = (kind: string, id?: string) => {
    if (!lastView || !lastLayout) return null;
    if (kind === "hq") { const hq = lastLayout.hq; const [x, y] = proj(lastView, hq.cx, (hq.y0 + hq.y1) / 2, 0); return { x, y }; }
    if (kind === "project") { const s = out.signs.find(q => q.id === id); if (s) return { x: s.x + s.w / 2, y: s.y + s.h / 2 }; const b = out.buildings.find(q => q.id === id); return b ? { x: (b.x0 + b.x1) / 2, y: b.y0 } : null; }
    if (kind === "thread") { const a = out.agents.find(q => q.agent.threadId === id); return a ? { x: a.x, y: a.y } : null; }
    return null;
  };
  return {
    setThreads(t: T[]) { threads = t; sceneData = scene(); dirty = true; draw(); },
    setProjects(p: P[]) { projects = p; sceneData = scene(); dirty = true; draw(); },
    setSchedules(s: S[]) { schedules = s; dirty = true; },
    resize() { measure(); draw(); },
    focusProject(id: string | null) { selected = id; dirty = true; draw(); },
    getAnchor: anchor,
    destroy() { alive = false; cancelAnimationFrame(raf); ro?.disconnect(); mq?.removeEventListener?.("change", onMq); cv.remove(); tipEl.remove(); },
  };
}
(globalThis as any).FreddaiCampus = { mount };
