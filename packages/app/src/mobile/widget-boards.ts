import { useEffect, useRef } from "react";
import type { BoardMeta, BoardsClient, BoardsLog, BoardsState } from "../boards/boards-api";
import { errorText } from "../boards/boards-api";
import { OUTBOX_SCOPE_KEY } from "./companion-cache";
import { nativePlatform } from "./native-platform";
import { clearWidgetBoards, setWidgetBoards, useNativeShell } from "./native-shell";

/**
 * Feeds the iOS Boards widget. The widget cannot talk to the Mac, so the phone writes a JSON snapshot (board list plus a short
 * text summary of each board) into the App Group container; see `WidgetBoardsStore.swift` for the file and `buildWidgetSnapshot` for the shape.
 */
export const WIDGET_SNAPSHOT_VERSION = 1;
export const MAX_WIDGET_METRICS = 4;
export const MAX_WIDGET_LINES = 12;
export const MAX_WIDGET_LINE_CHARS = 140;
/** Boards beyond this many (in snapshot order) get no summary. */
export const MAX_SUMMARIZED_BOARDS = 24;
export const WRITE_DEBOUNCE_MS = 1500;
export const FETCH_GAP_MS = 300;
/** A write that only moves `syncedAt` happens at most this often, so "last synced" stays fresh without spamming widget reloads. */
export const SYNCED_AT_REWRITE_MS = 5 * 60_000;
/** A board whose summary fetch failed is retried (same content hash) no sooner than this. */
export const FETCH_RETRY_MS = 5 * 60_000;
/** A board whose fetched content hash disagreed with the list hash is fetched again (for a new list hash) no sooner than this. */
export const MISMATCH_REFETCH_MS = 60_000;

export type WidgetMetric = { label: string; value: string };
export type BoardSummary = { hash: string; metrics: WidgetMetric[]; lines: string[] };
export type WidgetBoard = {
  id: string; title: string; description: string | null; scopeLabel: string | null;
  status: "ok" | "refreshing" | "failed"; statusDetail: string | null;
  updatedAt: number | null; checkedAt: number | null; pinned: boolean;
  metrics: WidgetMetric[]; lines: string[];
};
export type WidgetSnapshot = { version: 1; scope: string; syncedAt: number; boards: WidgetBoard[] };

type Log = BoardsLog;
const defaultLog: Log = (event, detail) => console.warn(`[widget-boards] ${event}`, detail);

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const truncate = (s: string, max = MAX_WIDGET_LINE_CHARS) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

// ---------------------------------------------------------------------------------------------------------------------
// HTML summary
// ---------------------------------------------------------------------------------------------------------------------

/** Never content: code, form controls, navigation / tab chrome, footers, dialogs, screen-reader-only text. */
const REMOVE_SELECTOR = "script,style,template,noscript,svg,head,title,meta,link,input,button,select,textarea,nav,footer,dialog,[role='dialog'],[role='alertdialog'],[role='navigation'],[role='toolbar'],[role='tablist'],[role='tab'],[role='menu'],.tabs-list,.tabs-trigger,.sr-only";
/** Not visible when the board first opens. A bare Tailwind `hidden` class counts as hidden (a responsive `md:block` pairing is ignored on purpose). */
const HIDDEN_SELECTOR = "[hidden],[aria-hidden='true'],.hidden,[data-state='inactive'],details:not([open])";
const PANEL_SELECTOR = ".tabs-content,[role='tabpanel']";
const TRIGGER_SELECTOR = ".tabs-trigger,[role='tab']";
const BLOCK_TAGS = new Set(["address", "article", "aside", "blockquote", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "li", "main", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul"]);
const BLOCK_SELECTOR = [...BLOCK_TAGS].join(",");
const CHROME_LINE = /^(refresh|refreshing|refresh now|updated|last updated|menu|close|back|more|show more|show less|view all|see all|loading|loading…|loading\.\.\.|n\/a)$/i;
/** "Updated …", "Last refreshed …", "As of …": freshness chrome, as a whole line or as one " · "-separated segment of a line. */
const FRESHNESS = /^(last\s+|data\s+)?(updated|refreshed|synced|checked|generated|as of)\b/i;
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
const DAY = "(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\\.?,?";
const DATE_TOKEN = new RegExp(`(?:\\b${DAY}\\s*)?(?:\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\b\\d{1,2}\\s+${MONTH}(?:,?\\s+\\d{4})?|\\b\\d{4}-\\d{2}-\\d{2}|\\b\\d{1,2}[/.]\\d{1,2}(?:[/.]\\d{2,4})?)|\\b\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\s*(?:am|pm))?(?:\\s+[A-Z]{2,4}\\b)?|\\b(?:today|yesterday|tomorrow|now)\\b|\\b(?:\\d+\\s*(?:s|m|h|d|min|mins|hr|hrs|day|days|hour|hours|minute|minutes)\\s+ago)\\b`, "gi");
const VALUE_START = /^[+\-−~≈]?\s?[$€£¥]?\s?\d/;
const LABEL_LETTERS = /\p{L}{2,}/u;
const COLON_PAIR = /^(\p{L}[\p{L}\p{N} /&'’-]{1,26}):\s+([+\-−~≈]?\s?[$€£¥]?\s?\d[^\s]{0,11}(?:\s?\p{L}{1,3})?)$/u;
const BADGE_CLASS = /(?:^|[\s_-])(?:badge|tag|chip|pill)(?:[\s_-]|$)/i;
const ARROW_END = /[↗→›»]\s*$/;
const HEADING_MAX = 48;

const looksLikeValue = (t: string) => t.length > 0 && t.length <= 12 && VALUE_START.test(t) && (t.match(/\p{L}/gu)?.length ?? 0) <= 3;
const looksLikeLabel = (t: string) => t.length > 0 && t.length <= 28 && LABEL_LETTERS.test(t) && !looksLikeValue(t);
const wordCount = (t: string) => (t.match(/\S+/g)?.length ?? 0);

/** A line made only of dates, times and relative times ("Dec 4 – Dec 11, 2026", "08:32 PT", "3 days ago") or only a number (a count badge). */
function isBareDateOrCount(t: string): boolean {
  if (/^[\s\d,.()+\-−%#/]*$/.test(t)) return true;
  return t.replace(DATE_TOKEN, "").replace(/[\s,.–—\-·|:()/]|\bto\b|\bat\b|\bon\b|\bupdated\b/gi, "") === "";
}

/** Drops "Updated …"-style and bare-date segments from a " · " / " | " joined line ("Dec 4 – Dec 11 · refreshed Dec 11 · 3 wins" becomes "3 wins"). */
function stripFreshness(t: string): string {
  const segs = t.split(/\s[·|•]\s/);
  if (segs.length < 2) return t;
  return segs.filter(seg => !FRESHNESS.test(seg.trim()) && !isBareDateOrCount(seg.trim())).join(" · ");
}

function isInlineHidden(el: Element): boolean {
  const style = el.getAttribute("style");
  return !!style && /display\s*:\s*none/i.test(style);
}

function emptySummary(): { metrics: WidgetMetric[]; lines: string[] } {
  return { metrics: [], lines: [] };
}

const triggerValue = (el: Element) => el.getAttribute("data-value") ?? el.getAttribute("data-tab") ?? el.getAttribute("aria-controls") ?? norm(el.textContent);
const panelValues = (el: Element) => [el.getAttribute("data-value"), el.getAttribute("data-tab"), el.id, el.getAttribute("aria-labelledby")].filter((v): v is string => !!v);
const isActiveTrigger = (el: Element) => el.getAttribute("aria-selected") === "true" || el.getAttribute("data-state") === "active" || /(?:^|\s)(?:active|is-active|selected|current)(?:\s|$)/.test(el.getAttribute("class") ?? "");

/** Tabs are switched by JS after load: only the initially active panel of each group (the marked one, else the first) is on screen. */
function dropInactivePanels(body: HTMLElement) {
  const panels = Array.from(body.querySelectorAll(PANEL_SELECTOR));
  if (panels.length < 2) return;
  const active = Array.from(body.querySelectorAll(TRIGGER_SELECTOR)).find(isActiveTrigger);
  const wanted = active ? triggerValue(active) : null;
  const groups = new Map<Element, Element[]>();
  for (const p of panels) { const g = groups.get(p.parentElement as Element); if (g) g.push(p); else groups.set(p.parentElement as Element, [p]); }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keep = (wanted ? group.find(p => panelValues(p).includes(wanted)) : undefined) ?? group[0]!;
    for (const p of group) if (p !== keep) p.remove();
  }
}

/** A short plain-text summary of a board's HTML for the widget: up to 4 stat tiles and up to 12 lines. Never throws. */
export function summarizeBoardHtml(html: string, title: string, log: Log = defaultLog): { metrics: WidgetMetric[]; lines: string[] } {
  try {
    if (!html || !html.trim()) return emptySummary();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const body = doc.body;
    if (!body) return emptySummary();
    // Rendered by JS from an embedded data blob: the static markup is a shell, so there is nothing trustworthy to read.
    if (doc.querySelector("script[type='application/json' i]")) return emptySummary();
    body.querySelectorAll(HIDDEN_SELECTOR).forEach(el => el.remove());
    body.querySelectorAll("[style]").forEach(el => { if (isInlineHidden(el)) el.remove(); });
    dropInactivePanels(body);
    body.querySelectorAll(REMOVE_SELECTOR).forEach(el => el.remove());

    const consumed = new Set<Element>();
    const metrics: WidgetMetric[] = [];
    const insideConsumed = (el: Element) => { for (let p: Element | null = el; p; p = p.parentElement) if (consumed.has(p)) return true; return false; };
    const addMetric = (a: string, b: string, ...els: Element[]) => {
      if (looksLikeValue(a) && looksLikeLabel(b)) metrics.push({ label: b, value: a });
      else if (looksLikeValue(b) && looksLikeLabel(a)) metrics.push({ label: a, value: b });
      else return false;
      for (const e of els) consumed.add(e);
      return true;
    };
    const leafTexts = (el: Element) => Array.from(el.querySelectorAll("*")).filter(d => d.children.length === 0 && norm(d.textContent)).map(d => norm(d.textContent));
    for (const el of Array.from(body.querySelectorAll("*"))) {
      if (metrics.length >= MAX_WIDGET_METRICS) break;
      if (el.tagName === "TR" || insideConsumed(el)) continue;
      // `<dt>label</dt><dd>value</dd>` (either order) in a definition-like grid.
      if (el.tagName === "DT") {
        const dd = el.nextElementSibling;
        if (dd?.tagName === "DD") addMetric(norm(el.textContent), norm(dd.textContent), el, dd);
        continue;
      }
      // A single "Label: 12" leaf is a stat only when its siblings are too (otherwise it is a sentence).
      if (el.children.length === 0) {
        const m = COLON_PAIR.exec(norm(el.textContent));
        if (m && el.parentElement && Array.from(el.parentElement.children).filter(k => k.children.length === 0 && COLON_PAIR.test(norm(k.textContent))).length >= 2 && looksLikeValue(m[2]!)) {
          metrics.push({ label: m[1]!, value: m[2]! });
          consumed.add(el);
        }
        continue;
      }
      // A tile: a small label and a big number, in either order, possibly one wrapper deeper.
      if (el.children.length > 3 || (el.textContent?.length ?? 0) > 60) continue;
      // Direct text next to the children would make this a sentence, not a tile.
      if (Array.from(el.childNodes).some(n => n.nodeType === 3 && norm(n.textContent))) continue;
      const leaves = leafTexts(el);
      if (leaves.length === 2 && el.querySelectorAll("*").length <= 6) addMetric(leaves[0]!, leaves[1]!, el);
    }

    const titleKey = norm(title).toLowerCase();
    const seen = new Set<string>();
    const lines: string[] = [];
    let pendingHeading: string | null = null;
    const addLine = (text: string) => {
      const key = text.toLowerCase();
      if (text.length < 2 || key === titleKey || CHROME_LINE.test(text) || seen.has(key)) return;
      seen.add(key);
      lines.push(truncate(text));
    };
    /** `kind`: "heading" waits for the first line of its section and is merged into it; "title" is the page h1. */
    const push = (raw: string, kind: "line" | "heading" | "title" = "line") => {
      let text = stripFreshness(norm(raw));
      if (!text || FRESHNESS.test(text) || isBareDateOrCount(text)) return;
      const key = text.toLowerCase();
      if (kind === "title" && titleKey && (key.includes(titleKey) || titleKey.includes(key))) return;
      if (kind === "heading" && text.length <= HEADING_MAX) { pendingHeading = text.replace(/[:：]\s*$/, ""); return; }
      if (kind === "line" && pendingHeading) { text = `${pendingHeading}: ${text}`; }
      if (kind !== "title" || true) pendingHeading = null;
      addLine(text);
    };
    const hasBlock = (el: Element) => !!el.querySelector(BLOCK_SELECTOR) || [...consumed].some(c => el.contains(c));
    type Piece = { t: string; kind: "text" | "inline" | "link" | "badge" };
    const walk = (el: Element) => {
      if (lines.length >= MAX_WIDGET_LINES || consumed.has(el)) return;
      const tag = el.tagName;
      if (tag === "TR") {
        const cells = Array.from(el.children);
        if (cells.length > 0 && cells.every(c => c.tagName === "TH")) return; // header row
        push(cells.map(c => norm(c.textContent)).filter(Boolean).join(" · "));
        return;
      }
      const kind = tag === "H1" ? "title" : /^H[2-6]$/.test(tag) || el.classList.contains("card-title") ? "heading" : "line";
      let pieces: Piece[] = [];
      const flush = () => {
        const ps = pieces; pieces = [];
        const base = ps.filter(p => p.kind === "text" || p.kind === "inline").map(p => p.t).join(" ").length;
        const kept = ps.filter(p => {
          if (p.kind !== "link") return true;
          // Link chrome next to real text ("thread", "Open ↗"); a link that is the whole line is the content.
          if (ARROW_END.test(p.t) && ps.length > 1) return false;
          return !(wordCount(p.t) <= 2 && base >= 15);
        });
        const extras = kept.filter(p => p.kind === "badge").map(p => p.t);
        const main = kept.filter(p => p.kind !== "badge");
        if (main.length === 0) return;
        const hasText = main.some(p => p.kind === "text");
        const mainText = hasText ? main.map(p => p.t).join(" ") : main.map(p => p.t).join(" · ");
        push([norm(mainText), ...extras.filter(x => !norm(mainText).includes(x))].join(" · "), kind);
      };
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 3) { const t = norm(child.textContent); if (t) pieces.push({ t, kind: "text" }); continue; }
        if (child.nodeType !== 1) continue;
        const c = child as Element;
        if (consumed.has(c)) { flush(); continue; }
        if (c.tagName === "BR") { flush(); continue; }
        if (BLOCK_TAGS.has(c.tagName.toLowerCase()) || hasBlock(c)) { flush(); walk(c); continue; }
        const t = norm(c.textContent);
        if (!t) continue;
        const cls = c.getAttribute("class") ?? "";
        pieces.push({ t, kind: BADGE_CLASS.test(cls) ? "badge" : c.tagName === "A" ? "link" : "inline" });
      }
      flush();
    };
    walk(body);
    return { metrics, lines: lines.slice(0, MAX_WIDGET_LINES) };
  } catch (e) {
    log("widget_boards.summary_parse_failed", { title, error: errorText(e) });
    return emptySummary();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------------------------------------------------

/** Pinned first, then most recently updated (ties by id); archived boards are left out. */
export function orderWidgetBoards(boards: readonly BoardMeta[]): BoardMeta[] {
  return boards.filter(b => !b.archived).sort((a, b) => Number(!!b.dashboard) - Number(!!a.dashboard) || (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id));
}

const epoch = (n: number | null | undefined): number | null => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);

export function buildWidgetSnapshot(boards: readonly BoardMeta[], summaries: ReadonlyMap<string, BoardSummary>, scope: string, syncedAt: number): WidgetSnapshot {
  return {
    version: WIDGET_SNAPSHOT_VERSION,
    scope,
    syncedAt,
    boards: orderWidgetBoards(boards).map(b => {
      const summary = summaries.get(b.id);
      const detail = b.statusDetail;
      return {
        id: b.id,
        title: b.title,
        description: norm(b.description) || null,
        scopeLabel: b.scope?.kind === "global" ? null : norm(b.scopeLabel) || null,
        status: b.status === "refreshing" || b.status === "failed" ? b.status : "ok",
        statusDetail: norm(detail?.reason) || (detail?.needsApproval ? "Needs approval" : null),
        updatedAt: epoch(b.updatedAt),
        checkedAt: epoch(b.checkedAt),
        pinned: !!b.dashboard,
        metrics: (summary?.metrics ?? []).slice(0, MAX_WIDGET_METRICS),
        lines: (summary?.lines ?? []).slice(0, MAX_WIDGET_LINES).map(l => truncate(l)),
      };
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------------------------------------------------

export type WidgetSyncerDeps = {
  client: Pick<BoardsClient, "get">;
  write: (json: string) => Promise<unknown>;
  log: Log;
  getScope: () => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  debounceMs?: number;
  fetchGapMs?: number;
  /** Where summaries survive between launches (keyed by board id + content hash, so only a board whose content changed is fetched again). Absent: memory only. */
  store?: SummaryStore;
  /** Resolves when it is fine to start fetching summaries (after the first paint, when the app is idle). Absent: at once. */
  idle?: () => Promise<void>;
  /** Board summaries fetched at the same time (each worker still waits `fetchGapMs` between its own fetches). Default 1. */
  concurrency?: number;
};
export type SummaryStore = { load(): Record<string, BoardSummary & { updatedAt?: number | null }>; save(summaries: Record<string, BoardSummary & { updatedAt?: number | null }>): void };

const SUMMARY_STORE_KEY = "freddai.widgetBoards.summaries.v1";
/** Summaries in localStorage, one blob per pairing scope. Never throws: a full or blocked storage just means memory-only. */
export function localSummaryStore(getScope: () => string, storage: () => Pick<Storage, "getItem" | "setItem"> | null = () => { try { return localStorage; } catch { return null; } }): SummaryStore {
  const key = () => `${SUMMARY_STORE_KEY}.${getScope()}`;
  return {
    load() {
      try { const raw = storage()?.getItem(key()); const parsed = raw ? JSON.parse(raw) : null; return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; }
    },
    save(summaries) { try { storage()?.setItem(key(), JSON.stringify(summaries)); } catch (e) { console.warn("[widget-boards] widget_boards.summary_store_failed", errorText(e)); } },
  };
}
/** The summary downloads start no sooner than this after launch: the widget is not on screen, so the first paint, the open thread and the first polls come first. */
export const SUMMARY_START_DELAY_MS = 3000;
/** Waits for the first paint, a quiet period and an idle moment (bounded), so the summary downloads never compete with the launch. */
const bootAt = Date.now();
export const afterFirstPaintIdle = (): Promise<void> => new Promise<void>(resolve => {
  const go = () => {
    const wait = Math.max(0, SUMMARY_START_DELAY_MS - (Date.now() - bootAt));
    if (wait > 0) { setTimeout(go2, wait); return; }
    go2();
  };
  const go2 = () => {
    const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) ric(() => resolve(), { timeout: 4000 }); else setTimeout(resolve, 1500);
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(go, 0)); else go();
});

/** The non-React core: remembers per-board summaries, fetches missing ones one at a time, and writes the snapshot when it changed. */
export function createWidgetBoardsSyncer(deps: WidgetSyncerDeps) {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  const debounceMs = deps.debounceMs ?? WRITE_DEBOUNCE_MS;
  const fetchGapMs = deps.fetchGapMs ?? FETCH_GAP_MS;
  const concurrency = Math.max(1, deps.concurrency ?? 1);
  const summaries = new Map<string, BoardSummary>();
  const inflight = new Set<string>();
  let restored = false;
  /** Summaries kept from an earlier launch are used only when their content hash still matches the board's. */
  const restore = () => {
    if (restored || !deps.store) return;
    restored = true;
    for (const [id, summary] of Object.entries(deps.store.load())) if (summary && typeof summary.hash === "string" && Array.isArray(summary.lines) && Array.isArray(summary.metrics)) summaries.set(id, summary);
  };
  const persist = () => { if (deps.store) deps.store.save(Object.fromEntries(summaries)); };
  const failed = new Map<string, { hash: string; at: number }>();
  /** The list hash each board was last fetched for (+ when, + whether the returned hash disagreed), so a Mac that reports a different hash in `boards.get` than in the list does not retrigger a fetch every cycle. */
  const fetchedFor = new Map<string, { listHash: string; at: number; mismatch: boolean }>();
  let latest: { boards: BoardMeta[]; syncedAt: number } | null = null;
  let written: { key: string; syncedAt: number } | null = null;
  let chain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let disposed = false;
  let writeFailing = false;

  const flush = () => {
    chain = chain.then(async () => {
      if (disposed || !latest) return;
      const snapshot = buildWidgetSnapshot(latest.boards, summaries, deps.getScope(), latest.syncedAt);
      const key = JSON.stringify({ ...snapshot, syncedAt: 0 });
      if (written && written.key === key && snapshot.syncedAt - written.syncedAt < SYNCED_AT_REWRITE_MS) return;
      try {
        await deps.write(JSON.stringify(snapshot));
        written = { key, syncedAt: snapshot.syncedAt };
        writeFailing = false;
      } catch (e) {
        if (!writeFailing) deps.log("widget_boards.write_failed", { error: errorText(e), boards: snapshot.boards.length });
        writeFailing = true;
      }
    });
    return chain;
  };
  const flushSoon = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { timer = undefined; void flush(); }, debounceMs); };

  const pending = (): BoardMeta | undefined => {
    if (!latest) return undefined;
    return orderWidgetBoards(latest.boards).slice(0, MAX_SUMMARIZED_BOARDS).find(b => {
      if (inflight.has(b.id)) return false;
      if (summaries.get(b.id)?.hash === b.hash) return false;
      const ff = fetchedFor.get(b.id);
      if (ff && summaries.has(b.id)) {
        if (ff.listHash === b.hash) return false;
        if (ff.mismatch && now() - ff.at < MISMATCH_REFETCH_MS) return false;
      }
      const f = failed.get(b.id);
      return !(f && f.hash === b.hash && now() - f.at < FETCH_RETRY_MS);
    });
  };

  async function worker() {
    for (let board = pending(); board && !disposed; board = pending()) {
      inflight.add(board.id);
      try {
        // `viewed` is omitted on purpose: the Mac only marks a board as viewed (resuming its paused refreshes) when it is true.
        const result = await deps.client.get(board.id, { viewed: false });
        const { metrics, lines } = summarizeBoardHtml(result.html, board.title, deps.log);
        const returnedHash = result.board?.hash ?? board.hash;
        const mismatch = returnedHash !== board.hash;
        summaries.set(board.id, { hash: returnedHash, metrics, lines });
        const prev = fetchedFor.get(board.id);
        fetchedFor.set(board.id, { listHash: board.hash, at: now(), mismatch });
        if (mismatch && !(prev?.mismatch && prev.listHash === board.hash)) deps.log("widget_boards.hash_mismatch", { board: board.id, listHash: board.hash, fetchedHash: returnedHash });
        failed.delete(board.id);
        persist();
      } catch (e) {
        summaries.delete(board.id);
        failed.set(board.id, { hash: board.hash, at: now() });
        deps.log("widget_boards.summary_fetch_failed", { board: board.id, error: errorText(e) });
      } finally { inflight.delete(board.id); }
      flushSoon();
      await sleep(fetchGapMs);
    }
  }
  async function summarize() {
    if (running) return;
    running = true;
    try {
      if (deps.idle) await deps.idle();
      if (disposed) return;
      // Boards whose summary is already held (this session, or kept from an earlier launch with the same content hash) are never fetched.
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    } finally { running = false; }
  }

  return {
    /** A successful board list arrived (`syncedAt` = when). Writes meta-only data at once, then summaries as they arrive. */
    update(boards: BoardMeta[], syncedAt: number) {
      if (disposed) return;
      restore();
      latest = { boards, syncedAt };
      const ids = new Set(boards.map(b => b.id));
      let dropped = false;
      for (const id of [...summaries.keys()]) if (!ids.has(id)) { summaries.delete(id); dropped = true; }
      if (dropped) persist();
      for (const id of [...failed.keys()]) if (!ids.has(id)) failed.delete(id);
      for (const id of [...fetchedFor.keys()]) if (!ids.has(id)) fetchedFor.delete(id);
      void flush();
      void summarize();
    },
    /** Forget what was written (after the snapshot was cleared elsewhere). */
    reset() { summaries.clear(); failed.clear(); fetchedFor.clear(); written = null; latest = null; restored = true; persist(); },
    dispose() { disposed = true; if (timer) clearTimeout(timer); },
    flush,
  };
}

/** Clears the widget snapshot, logging a failure loudly. Used on re-pair, sign-out and when the host has no Boards. */
export async function clearWidgetSnapshot(log: Log = defaultLog): Promise<void> {
  try { await clearWidgetBoards(); } catch (e) { log("widget_boards.clear_failed", { error: errorText(e) }); console.error("[widget-boards] widget_boards.clear_failed", e); }
}

const currentScope = () => { try { return localStorage.getItem(OUTBOX_SCOPE_KEY) ?? ""; } catch { return ""; } };

/**
 * Keeps the iOS Boards widget snapshot in step with the boards list. No-op outside the iOS native shell.
 * `hostLacksBoards`: the host answered a snapshot and does not offer Boards, so nothing of them may stay in the widget (being offline is not that).
 */
export function useWidgetBoardsSync(client: BoardsClient | undefined, state: Pick<BoardsState, "boards" | "loadedAt" | "unavailable">, options: { log?: Log; hostLacksBoards?: boolean } = {}): void {
  const nativeShell = useNativeShell();
  const native = nativeShell && nativePlatform() === "ios";
  const logRef = useRef(options.log);
  logRef.current = options.log;
  const log = useRef<Log>((event, detail) => (logRef.current ?? defaultLog)(event, detail)).current;
  const syncer = useRef<ReturnType<typeof createWidgetBoardsSyncer> | null>(null);
  const cleared = useRef(false);
  const lacks = !!options.hostLacksBoards || state.unavailable;

  useEffect(() => {
    if (!native || !client) return;
    const s = createWidgetBoardsSyncer({ client, write: setWidgetBoards, log, getScope: currentScope, store: localSummaryStore(currentScope), idle: afterFirstPaintIdle, concurrency: 2 });
    syncer.current = s;
    return () => { s.dispose(); if (syncer.current === s) syncer.current = null; };
  }, [native, client, log]);

  useEffect(() => {
    if (!native) return;
    if (lacks) {
      if (!cleared.current) { cleared.current = true; syncer.current?.reset(); void clearWidgetSnapshot(log); }
      return;
    }
    cleared.current = false;
    if (state.loadedAt != null) syncer.current?.update(state.boards, state.loadedAt);
  }, [native, lacks, state.boards, state.loadedAt, log, client]);
}
