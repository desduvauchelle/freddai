import { useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Loader2 } from "lucide-react";
import { openBoardExternal, routeBoardLink } from "./board-links";
import { BOARD_DATA_OPS, errorText, type BoardDataOp, type BoardsClient } from "./boards-api";
import freddaiApi from "../../../board-kit/src/freddai-api.js?raw";
import boardKit from "../../../board-kit/dist/board-kit.html?raw";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
/** A random 32-character token the board bridge must echo; messages without it are ignored. */
export function makeNonce(length = 32): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => ALPHABET[b % ALPHABET.length]).join("");
}

export type BoardMessage = { source: "freddai-board"; nonce: string; type: "ready" } | { source: "freddai-board"; nonce: string; type: "link"; href: string; raw?: string } | { source: "freddai-board"; nonce: string; type: "escape" }
  | { source: "freddai-board"; nonce: string; type: "data"; id: string; op: BoardDataOp; args: Record<string, unknown> };
/** A message is accepted only from this exact frame, with the board-bridge source marker and this frame's nonce. */
export function acceptBoardMessage(event: { source: unknown; data: unknown }, frame: unknown, nonce: string): BoardMessage | null {
  if (!frame || event.source !== frame) return null;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== "object" || data.source !== "freddai-board" || data.nonce !== nonce) return null;
  if (data.type === "ready") return { source: "freddai-board", nonce, type: "ready" };
  if (data.type === "escape") return { source: "freddai-board", nonce, type: "escape" };
  if (data.type === "data") {
    const { id, op, args } = data;
    if (typeof id !== "string" || !id || id.length > 100 || typeof op !== "string" || !(BOARD_DATA_OPS as readonly string[]).includes(op)) return null;
    if (!args || typeof args !== "object" || Array.isArray(args)) return null;
    return { source: "freddai-board", nonce, type: "data", id, op: op as BoardDataOp, args: args as Record<string, unknown> };
  }
  if (data.type === "link" && typeof data.href === "string") return { source: "freddai-board", nonce, type: "link", href: data.href, raw: typeof data.raw === "string" ? data.raw : undefined };
  return null;
}

export type BoardColorScheme = "light" | "dark";
/** What the host tells a board about the app's look: applied on the board's root element and kept in sync by `theme` messages. */
export type BoardAppearance = { appearance: BoardColorScheme; theme?: string };
const THEME_RE = /^[a-z0-9-]{1,32}$/;

/** Mirror of the native `inject` root handling: drops the board's own data-freddai-* attributes, merges `dark` into class, adds the host's. */
export function applyRootAppearance(html: string, look: BoardAppearance): string {
  const attrs = (existing: string) => {
    const kept: string[] = []; let classes: string[] = [];
    for (const m of existing.matchAll(/([^\s=/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g)) {
      const name = m[1].toLowerCase();
      if (name === "data-freddai-appearance" || name === "data-freddai-theme") continue;
      if (name === "class") { classes = (m[2] ?? "").replace(/^["']|["']$/g, "").split(/\s+/).filter(Boolean); continue; }
      kept.push(m[0]);
    }
    classes = classes.filter(c => c !== "dark");
    if (look.appearance === "dark") classes.push("dark");
    const theme = look.theme && THEME_RE.test(look.theme) ? ` data-freddai-theme="${look.theme}"` : "";
    return `${kept.map(a => ` ${a}`).join("")}${classes.length ? ` class="${classes.join(" ")}"` : ""} data-freddai-appearance="${look.appearance}"${theme}`;
  };
  const tag = /<html(?=[\s>/])((?:"[^"]*"|'[^']*'|[^>"'])*)>/i.exec(html);
  if (tag) return `${html.slice(0, tag.index)}<html${attrs(tag[1])}>${html.slice(tag.index + tag[0].length)}`;
  const doctype = /^(\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>)?/i.exec(html)![0];
  return `${doctype}<html${attrs("")}>${html.slice(doctype.length)}`;
}

/** Browser-only stand-in for the host's frame bridge (`pnpm dev:app`, tests). Real builds get the bridge and kit from the native `board_frame_put` + scheme handler. */
export function injectBridge(html: string, nonce: string, look?: BoardAppearance): string {
  const script = `<script>(function(){var N=${JSON.stringify(nonce)};function post(m){m.source="freddai-board";m.nonce=N;parent.postMessage(m,"*")}`
    + `document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a||!e.isTrusted)return;var h=a.getAttribute("href")||"";if(h.charAt(0)==="#")return;e.preventDefault();post({type:"link",href:a.href||h,raw:h})},true);`
    + `window.addEventListener("keydown",function(e){if(!e.isTrusted||e.key!=="Escape")return;if(document.querySelector(".dialog:not([hidden])"))return;post({type:"escape"})},true);`
    + `window.addEventListener("message",function(e){if(e.source!==parent)return;var d=e.data;if(!d||typeof d!=="object"||d.source!=="freddai-host"||d.type!=="theme")return;var r=document.documentElement;`
    + `if(d.appearance==="dark"||d.appearance==="light"){r.setAttribute("data-freddai-appearance",d.appearance);r.classList.toggle("dark",d.appearance==="dark")}`
    + `if(typeof d.theme==="string"&&/^[a-z0-9-]{1,32}$/.test(d.theme))r.setAttribute("data-freddai-theme",d.theme);else r.removeAttribute("data-freddai-theme")});`
    + `function send(t,x){var m={type:t};if(x)for(var k in x)m[k]=x[k];post(m)}\n${freddaiApi}\n`
    + `post({type:"ready"})})();<\/script>${boardKit}`;
  if (look) html = applyRootAppearance(html, look);
  const head = /<head(?=[\s>/])[^>]*>/i.exec(html) ?? /<html(?=[\s>/])[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  if (!head) return script + html;
  const at = head.index + head[0].length;
  return html.slice(0, at) + script + html.slice(at);
}

/** The app's own appearance (not the OS's): `data-freddai-appearance`, falling back to the `dark` class. */
export function boardColorScheme(root: { dataset: DOMStringMap; classList: { contains(name: string): boolean } }): BoardColorScheme {
  const appearance = root.dataset.freddaiAppearance;
  if (appearance === "dark" || appearance === "light") return appearance;
  return root.classList.contains("dark") ? "dark" : "light";
}
function readAppearance(root: HTMLElement): BoardAppearance {
  const theme = root.dataset.freddaiTheme;
  return { appearance: boardColorScheme(root), theme: theme && THEME_RE.test(theme) ? theme : undefined };
}
function useAppAppearance(): BoardAppearance {
  const [look, setLook] = useState<BoardAppearance>(() => readAppearance(document.documentElement));
  useEffect(() => {
    const root = document.documentElement;
    const update = () => setLook(prev => { const next = readAppearance(root); return prev.appearance === next.appearance && prev.theme === next.theme ? prev : next; });
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["data-freddai-appearance", "data-freddai-theme", "class"] });
    return () => observer.disconnect();
  }, []);
  return look;
}

type FrameState = { kind: "loading" } | { kind: "ready"; url: string } | { kind: "error"; message: string };

/** Renders untrusted board HTML in a sandboxed iframe that fills its parent. Links the board reports are routed here. */
export function BoardFrame({ html, title, boardId, client, onOpenThread, onOpenBoard, onEscape }: {
  html: string; title: string; boardId?: string;
  /** Backs the board's `window.freddai` storage. Without it (and a boardId) the board gets a clear "can't store data" error. */
  client?: Pick<BoardsClient, "data">; onOpenThread?: (id: string) => void; onOpenBoard?: (id: string) => void;
  /** The board reported a trusted Escape key press (a cross-origin iframe swallows keys, so the parent never sees it). */
  onEscape?: () => void;
}) {
  const nonce = useMemo(() => makeNonce(), [html]);
  const native = isTauri();
  const [state, setState] = useState<FrameState>(native ? { kind: "loading" } : { kind: "ready", url: "" });
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState("");
  const iframe = useRef<HTMLIFrameElement>(null);
  const look = useAppAppearance();
  const colorScheme = look.appearance;
  // The appearance at (re)load time goes into the document; later changes are posted to the live frame, never a reload.
  const lookRef = useRef(look);
  lookRef.current = look;
  const srcDoc = useMemo(() => native ? "" : injectBridge(html, nonce, lookRef.current), [native, html, nonce]);
  const handlers = useRef({ onOpenThread, onOpenBoard, onEscape, client });
  handlers.current = { onOpenThread, onOpenBoard, onEscape, client };

  useEffect(() => {
    setLoaded(false); setNotice("");
    if (!native) { setState({ kind: "ready", url: "" }); return; }
    let cancelled = false, url = "";
    setState({ kind: "loading" });
    invoke<{ url: string }>("board_frame_put", { html, nonce, appearance: lookRef.current.appearance, theme: lookRef.current.theme ?? null }).then(result => {
      if (cancelled) { void invoke("board_frame_drop", { url: result.url }).catch(e => console.warn("[boards] board_frame_drop failed", e)); return; }
      url = result.url; setState({ kind: "ready", url });
    }).catch(e => {
      console.warn("[boards] board_frame_put failed", e);
      if (!cancelled) setState({ kind: "error", message: errorText(e) });
    });
    return () => { cancelled = true; if (url) void invoke("board_frame_drop", { url }).catch(e => console.warn("[boards] board_frame_drop failed", e)); };
  }, [html, nonce, native]);

  const postLook = () => iframe.current?.contentWindow?.postMessage({ source: "freddai-host", type: "theme", appearance: lookRef.current.appearance, theme: lookRef.current.theme ?? null }, "*");
  useEffect(() => { postLook(); }, [look]); // postLook only reads refs
  // The board id is the host's own prop, never taken from the message, so a board can only ever reach its own storage.
  const answerData = async (message: Extract<BoardMessage, { type: "data" }>) => {
    const target = iframe.current?.contentWindow;
    const reply = (body: { ok: true; result: unknown } | { ok: false; error: string }) => target?.postMessage({ source: "freddai-host", type: "data-result", id: message.id, ...body }, "*");
    const dataClient = handlers.current.client;
    if (!boardId || !dataClient) { reply({ ok: false, error: "This board preview can't store data" }); return; }
    try {
      reply({ ok: true, result: (await dataClient.data(boardId, message.op, message.args)) ?? null });
    } catch (e) {
      const error = errorText(e);
      console.error("[boards] board_data_failed", JSON.stringify({ event: "board_data_failed", boardId, op: message.op, error }));
      reply({ ok: false, error });
    }
  };
  const answerDataRef = useRef(answerData);
  answerDataRef.current = answerData;
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = acceptBoardMessage(event, iframe.current?.contentWindow, nonce);
      if (!message) return;
      if (message.type === "ready") { setLoaded(true); postLook(); return; }
      if (message.type === "escape") { handlers.current.onEscape?.(); return; }
      if (message.type === "data") { void answerDataRef.current(message); return; }
      const route = routeBoardLink(message.href, { raw: message.raw, origin: window.location.origin });
      setNotice("");
      if (route.kind === "thread") {
        if (handlers.current.onOpenThread) handlers.current.onOpenThread(route.id);
        else setNotice("Thread links are not available here.");
      } else if (route.kind === "board") {
        if (handlers.current.onOpenBoard) handlers.current.onOpenBoard(route.id);
        else setNotice("Board links are not available here.");
      } else if (route.kind === "external") void openBoardExternal(route.url).then(problem => { if (problem) setNotice(problem); });
      else { console.warn("[boards] board_link_blocked", JSON.stringify({ event: "board_link_blocked", url: message.href, raw: message.raw, board: boardId ?? null, reason: route.reason })); setNotice(`Link blocked: ${route.reason}`); }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [nonce, boardId]); // postLook only reads refs

  if (state.kind === "error") return <div className="board-frame" role="alert"><p className="board-frame-error">Could not display this board: {state.message}</p></div>;
  const common = { ref: iframe, className: "board-frame-iframe", sandbox: "allow-scripts", referrerPolicy: "no-referrer" as const, title, style: { colorScheme, backgroundColor: "var(--background)" }, onLoad: () => setLoaded(true) };
  return <div className="board-frame" data-loaded={loaded || undefined}>
    {state.kind === "loading" && <div className="board-frame-loading" role="status"><Loader2 className="board-spin" size={18} aria-hidden="true" />Loading board…</div>}
    {state.kind === "ready" && (native ? <iframe key={state.url} {...common} src={state.url} /> : <iframe key={nonce} {...common} srcDoc={srcDoc} />)}
    {notice && <div className="board-frame-notice" role="status">{notice}<button type="button" aria-label="Dismiss" onClick={() => setNotice("")}>×</button></div>}
  </div>;
}
