import { useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Loader2 } from "lucide-react";
import { openBoardExternal, routeBoardLink } from "./board-links";
import { errorText } from "./boards-api";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
/** A random 32-character token the board bridge must echo; messages without it are ignored. */
export function makeNonce(length = 32): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => ALPHABET[b % ALPHABET.length]).join("");
}

export type BoardMessage = { source: "freddai-board"; nonce: string; type: "ready" } | { source: "freddai-board"; nonce: string; type: "link"; href: string; raw?: string } | { source: "freddai-board"; nonce: string; type: "escape" };
/** A message is accepted only from this exact frame, with the board-bridge source marker and this frame's nonce. */
export function acceptBoardMessage(event: { source: unknown; data: unknown }, frame: unknown, nonce: string): BoardMessage | null {
  if (!frame || event.source !== frame) return null;
  const data = event.data as Record<string, unknown> | null;
  if (!data || typeof data !== "object" || data.source !== "freddai-board" || data.nonce !== nonce) return null;
  if (data.type === "ready") return { source: "freddai-board", nonce, type: "ready" };
  if (data.type === "escape") return { source: "freddai-board", nonce, type: "escape" };
  if (data.type === "link" && typeof data.href === "string") return { source: "freddai-board", nonce, type: "link", href: data.href, raw: typeof data.raw === "string" ? data.raw : undefined };
  return null;
}

/** Browser-only stand-in for the host's frame bridge (`pnpm dev:app`, tests). Real builds get the bridge from `board_frame_put`. */
export function injectBridge(html: string, nonce: string): string {
  const script = `<script>(function(){var N=${JSON.stringify(nonce)};function post(m){m.source="freddai-board";m.nonce=N;parent.postMessage(m,"*")}`
    + `document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a||!e.isTrusted)return;var h=a.getAttribute("href")||"";if(h.charAt(0)==="#")return;e.preventDefault();post({type:"link",href:a.href||h,raw:h})},true);`
    + `window.addEventListener("keydown",function(e){if(!e.isTrusted||e.key!=="Escape")return;post({type:"escape"})},true);`
    + `post({type:"ready"})})();<\/script>`;
  const head = /<head[^>]*>/i.exec(html) ?? /<html[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  if (!head) return script + html;
  const at = head.index + head[0].length;
  return html.slice(0, at) + script + html.slice(at);
}

export type BoardColorScheme = "light" | "dark";
/** The app's own appearance (not the OS's): `data-freddai-appearance`, falling back to the `dark` class. */
export function boardColorScheme(root: { dataset: DOMStringMap; classList: { contains(name: string): boolean } }): BoardColorScheme {
  const appearance = root.dataset.freddaiAppearance;
  if (appearance === "dark" || appearance === "light") return appearance;
  return root.classList.contains("dark") ? "dark" : "light";
}
function useAppAppearance(): BoardColorScheme {
  const [scheme, setScheme] = useState<BoardColorScheme>(() => boardColorScheme(document.documentElement));
  useEffect(() => {
    const root = document.documentElement;
    const update = () => setScheme(boardColorScheme(root));
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["data-freddai-appearance", "class"] });
    return () => observer.disconnect();
  }, []);
  return scheme;
}

type FrameState = { kind: "loading" } | { kind: "ready"; url: string } | { kind: "error"; message: string };

/** Renders untrusted board HTML in a sandboxed iframe that fills its parent. Links the board reports are routed here. */
export function BoardFrame({ html, title, boardId, onOpenThread, onOpenBoard, onEscape }: {
  html: string; title: string; boardId?: string; onOpenThread?: (id: string) => void; onOpenBoard?: (id: string) => void;
  /** The board reported a trusted Escape key press (a cross-origin iframe swallows keys, so the parent never sees it). */
  onEscape?: () => void;
}) {
  const nonce = useMemo(() => makeNonce(), [html]);
  const native = isTauri();
  const [state, setState] = useState<FrameState>(native ? { kind: "loading" } : { kind: "ready", url: "" });
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState("");
  const iframe = useRef<HTMLIFrameElement>(null);
  const colorScheme = useAppAppearance();
  const srcDoc = useMemo(() => native ? "" : injectBridge(html, nonce), [native, html, nonce]);
  const handlers = useRef({ onOpenThread, onOpenBoard, onEscape });
  handlers.current = { onOpenThread, onOpenBoard, onEscape };

  useEffect(() => {
    setLoaded(false); setNotice("");
    if (!native) { setState({ kind: "ready", url: "" }); return; }
    let cancelled = false, url = "";
    setState({ kind: "loading" });
    invoke<{ url: string }>("board_frame_put", { html, nonce }).then(result => {
      if (cancelled) { void invoke("board_frame_drop", { url: result.url }).catch(e => console.warn("[boards] board_frame_drop failed", e)); return; }
      url = result.url; setState({ kind: "ready", url });
    }).catch(e => {
      console.warn("[boards] board_frame_put failed", e);
      if (!cancelled) setState({ kind: "error", message: errorText(e) });
    });
    return () => { cancelled = true; if (url) void invoke("board_frame_drop", { url }).catch(e => console.warn("[boards] board_frame_drop failed", e)); };
  }, [html, nonce, native]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = acceptBoardMessage(event, iframe.current?.contentWindow, nonce);
      if (!message) return;
      if (message.type === "ready") { setLoaded(true); return; }
      if (message.type === "escape") { handlers.current.onEscape?.(); return; }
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
  }, [nonce, boardId]);

  if (state.kind === "error") return <div className="board-frame" role="alert"><p className="board-frame-error">Could not display this board: {state.message}</p></div>;
  const common = { ref: iframe, className: "board-frame-iframe", sandbox: "allow-scripts", referrerPolicy: "no-referrer" as const, title, style: { colorScheme, backgroundColor: "var(--background)" }, onLoad: () => setLoaded(true) };
  return <div className="board-frame" data-loaded={loaded || undefined}>
    {state.kind === "loading" && <div className="board-frame-loading" role="status"><Loader2 className="board-spin" size={18} aria-hidden="true" />Loading board…</div>}
    {state.kind === "ready" && (native ? <iframe key={state.url} {...common} src={state.url} /> : <iframe key={nonce} {...common} srcDoc={srcDoc} />)}
    {notice && <div className="board-frame-notice" role="status">{notice}<button type="button" aria-label="Dismiss" onClick={() => setNotice("")}>×</button></div>}
  </div>;
}
