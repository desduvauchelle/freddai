import { useEffect } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

// macOS 27 only honours a window drag when performWindowDragWithEvent: runs synchronously inside the real mouseDown:.
// So the webview reports its drag geometry to Rust (native_drag.rs), which handles the mouseDown natively.
// Coordinates are CSS px in viewport space, which equals AppKit points.

export type DragRect = { x: number; y: number; w: number; h: number };
export type DragGeometry = { regions: DragRect[]; holes: DragRect[] };

export const DRAG_HOLE_SELECTOR = [
  "button", "a[href]", "input", "textarea", "select", "[role=button]", "[role=tab]", "[role=menuitem]",
  "[contenteditable=true]", '[tabindex]:not([tabindex="-1"])', ".thread-title-label", ".thread-title-editor",
  "[role=dialog]", "[role=alertdialog]", "[role=menu]", "[role=listbox]", "[data-radix-popper-content-wrapper]", "[data-no-drag]",
].join(",");

function rectOf(el: Element, viewW: number, viewH: number): DragRect | null {
  const r = el.getBoundingClientRect();
  const x = Math.max(0, r.left), y = Math.max(0, r.top);
  const w = Math.min(viewW, r.right) - x, h = Math.min(viewH, r.bottom) - y;
  if (!(w > 0) || !(h > 0)) return null;
  return { x, y, w, h };
}

export function collectDragGeometry(root: Document = document): DragGeometry {
  const view = root.defaultView ?? window;
  const viewW = view.innerWidth, viewH = view.innerHeight;
  const regions: DragRect[] = [];
  const holes: DragRect[] = [];
  const regionEls = Array.from(root.querySelectorAll("[data-tauri-drag-region]")).filter(el => el.getAttribute("data-tauri-drag-region") !== "false");
  for (const el of regionEls) {
    const r = rectOf(el, viewW, viewH);
    if (r) regions.push(r);
  }
  if (regions.length === 0) return { regions, holes };
  for (const el of Array.from(root.querySelectorAll(DRAG_HOLE_SELECTOR))) {
    const style = view.getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") continue;
    // Elements that never receive clicks (e.g. pointer-events:none wrappers) are not holes.
    if (style.pointerEvents === "none") continue;
    const r = rectOf(el, viewW, viewH);
    // Only holes that overlap a region can change the hit test; this also keeps the payload small.
    if (r && regions.some(g => r.x < g.x + g.w && r.x + r.w > g.x && r.y < g.y + g.h && r.y + r.h > g.y)) holes.push(r);
  }
  return { regions, holes };
}

const key = (g: DragGeometry) => JSON.stringify([g.regions.map(r => [r.x, r.y, r.w, r.h].map(Math.round)), g.holes.map(r => [r.x, r.y, r.w, r.h].map(Math.round))]);

export function useNativeDragRegions() {
  useEffect(() => {
    if (!isTauri() || !/Mac/i.test(navigator.userAgent)) return;
    let label: string;
    try { label = getCurrentWindow().label; } catch { return; }
    let last = "";
    let frame = 0;
    const send = () => {
      frame = 0;
      const geometry = collectDragGeometry();
      const next = key(geometry);
      if (next === last) return;
      last = next;
      invoke("set_drag_regions", { label, regions: geometry.regions, holes: geometry.holes }).catch(err => {
        last = "";
        console.error(JSON.stringify({ event: "native_drag.set_drag_regions_failed", label, error: String((err as { message?: unknown } | null)?.message ?? err) }));
      });
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(send); };
    const resize = new ResizeObserver(schedule);
    const observed = new Set<Element>();
    const observeRegions = () => {
      for (const el of Array.from(document.querySelectorAll("[data-tauri-drag-region]"))) {
        if (!observed.has(el)) { observed.add(el); resize.observe(el); }
      }
      for (const el of Array.from(observed)) if (!el.isConnected) { observed.delete(el); resize.unobserve(el); }
    };
    const mutations = new MutationObserver(() => { observeRegions(); schedule(); });
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true });
    observeRegions();
    window.addEventListener("resize", schedule);
    document.addEventListener("fullscreenchange", schedule);
    schedule();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      resize.disconnect(); mutations.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("fullscreenchange", schedule);
    };
  }, []);
}
