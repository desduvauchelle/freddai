import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { threadLinkId } from "../conversation/ThreadChip";

export type BoardLinkRoute =
  | { kind: "thread"; id: string } | { kind: "board"; id: string }
  | { kind: "external"; url: string } | { kind: "blocked"; reason: string };

/** `freddai://page/<id>` is the pre-rename form: existing board HTML still contains it, so it must keep resolving. */
const BOARD_LINK = /^freddai:\/\/(?:board|page)\/([A-Za-z0-9_-]+)\/?$/;
/** The board id in a `freddai://board/<id>` (or legacy `freddai://page/<id>`) link, or undefined for any other href. */
export const boardLinkId = (href: string) => BOARD_LINK.exec(href)?.[1];

/** True for hosts that only mean something on the machine serving the app (never a real external site). */
export function isLocalBoardHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Decides what a click on a link inside an untrusted board may do. Anything not explicitly allowed is blocked.
 * `opts.raw` is the href attribute exactly as authored (the bridge sends `href` resolved against the frame's URL, so a relative
 * link such as `page2.html` arrives as an absolute localhost URL); `opts.origin` is the app's own origin.
 * A board is one HTML document: relative, file:, about: and localhost/own-origin links never leave the viewer.
 */
export function routeBoardLink(href: string, opts: { raw?: string; origin?: string } = {}): BoardLinkRoute {
  const raw = (href ?? "").trim();
  if (!raw) return { kind: "blocked", reason: "empty link" };
  const authored = (opts.raw ?? "").trim();
  if (authored && !/^[a-z][a-z0-9+.-]*:/i.test(authored) && !authored.startsWith("#")) return { kind: "blocked", reason: "boards are a single page, links to other pages don't work" };
  const thread = threadLinkId(raw);
  if (thread) return { kind: "thread", id: thread };
  const board = boardLinkId(raw);
  if (board) return { kind: "board", id: board };
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1]?.toLowerCase();
  if (!scheme) return { kind: "blocked", reason: "invalid link" };
  if (scheme === "http" || scheme === "https") {
    try {
      const url = new URL(raw);
      if (url.hostname && (isLocalBoardHost(url.hostname) || (opts.origin && url.origin === opts.origin))) return { kind: "blocked", reason: "boards are a single page, links to local addresses don't work" };
      if (url.hostname) return { kind: "external", url: url.href };
    } catch { /* malformed */ }
    return { kind: "blocked", reason: "invalid link" };
  }
  if (scheme === "mailto") return /^mailto:.+/i.test(raw) ? { kind: "external", url: raw } : { kind: "blocked", reason: "invalid link" };
  return { kind: "blocked", reason: scheme };
}

/**
 * The opener capability (apps/native/src-tauri/capabilities/default.json) allows `mailto:*` alongside http(s), so mail links open.
 * Set this to false (which shows a visible notice) on any platform whose capability does not allow it.
 */
export const MAILTO_OPEN_PERMITTED = true;

/** Opens an external link the way chat messages do. Resolves with a user-visible problem, or null when handed off. */
export async function openBoardExternal(url: string): Promise<string | null> {
  if (isTauri()) {
    if (/^mailto:/i.test(url) && !MAILTO_OPEN_PERMITTED) {
      console.warn("[boards] mailto link not opened: the app's opener scope allows only http(s)", url);
      return "Mail links can't be opened from a board yet. Copy the address instead.";
    }
    try { await openUrl(url); return null; }
    catch (e) { console.warn("[boards] could not open link", url, e); return "Couldn't open the link."; }
  }
  window.open(url, "_blank", "noopener,noreferrer");
  return null;
}
