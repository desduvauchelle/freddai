import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";

const tauri = vi.hoisted(() => ({ isTauri: vi.fn(() => false), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => tauri);
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
import { BoardFrame, acceptBoardMessage, injectBridge, makeNonce, boardColorScheme } from "./BoardFrame";

afterEach(() => { cleanup(); tauri.isTauri.mockReturnValue(false); tauri.invoke.mockReset(); });

describe("acceptBoardMessage", () => {
  const frame = {}, nonce = "n".repeat(32);
  const good = { source: "freddai-board", nonce, type: "link", href: "https://example.com" };
  it("accepts the right frame, source and nonce", () => {
    expect(acceptBoardMessage({ source: frame, data: good }, frame, nonce)).toEqual(good);
    expect(acceptBoardMessage({ source: frame, data: { source: "freddai-board", nonce, type: "ready" } }, frame, nonce)?.type).toBe("ready");
    expect(acceptBoardMessage({ source: frame, data: { source: "freddai-board", nonce, type: "escape", key: "Enter" } }, frame, nonce)).toEqual({ source: "freddai-board", nonce, type: "escape" });
  });
  it("ignores a wrong nonce, a wrong window and a wrong source field", () => {
    expect(acceptBoardMessage({ source: frame, data: { ...good, nonce: "other" } }, frame, nonce)).toBeNull();
    expect(acceptBoardMessage({ source: {}, data: good }, frame, nonce)).toBeNull();
    expect(acceptBoardMessage({ source: null, data: good }, null, nonce)).toBeNull();
    expect(acceptBoardMessage({ source: frame, data: { ...good, source: "evil" } }, frame, nonce)).toBeNull();
    expect(acceptBoardMessage({ source: frame, data: "freddai-board" }, frame, nonce)).toBeNull();
    const escape = { source: "freddai-board", nonce, type: "escape" };
    expect(acceptBoardMessage({ source: frame, data: { ...escape, nonce: "other" } }, frame, nonce)).toBeNull();
    expect(acceptBoardMessage({ source: {}, data: escape }, frame, nonce)).toBeNull();
    expect(acceptBoardMessage({ source: frame, data: { ...escape, source: "evil" } }, frame, nonce)).toBeNull();
    expect(acceptBoardMessage({ source: frame, data: { ...good, type: "link", href: 3 } }, frame, nonce)).toBeNull();
  });
});

it("makes unguessable URL-safe nonces of at least 24 characters", () => {
  const a = makeNonce(), b = makeNonce();
  expect(a).toMatch(/^[A-Za-z0-9_-]{24,}$/);
  expect(a).not.toBe(b);
});
it("injects the bridge after <head> without changing the doctype position", () => {
  const out = injectBridge("<!doctype html><html><head><title>x</title></head><body></body></html>", "abc");
  expect(out.startsWith("<!doctype html><html><head><script>")).toBe(true);
  expect(out).toContain('var N="abc"');
});

describe("BoardFrame in a browser (srcDoc fallback)", () => {
  const nonceOf = (iframe: HTMLIFrameElement) => /var N="([^"]+)"/.exec(iframe.srcdoc)![1];
  const send = (source: unknown, data: unknown) => act(() => { window.dispatchEvent(new MessageEvent("message", { source: source as Window, data })); });
  it("sandboxes with allow-scripts only and routes accepted links", async () => {
    const onOpenThread = vi.fn(), onOpenBoard = vi.fn();
    render(<BoardFrame html="<html><head></head><body>hi</body></html>" title="T" onOpenThread={onOpenThread} onOpenBoard={onOpenBoard} />);
    const iframe = screen.getByTitle("T") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    const nonce = nonceOf(iframe), win = iframe.contentWindow;
    send(win, { source: "freddai-board", nonce: "wrong", type: "link", href: "freddai://thread/t1" });
    send({}, { source: "freddai-board", nonce, type: "link", href: "freddai://thread/t1" });
    send(win, { source: "other", nonce, type: "link", href: "freddai://thread/t1" });
    expect(onOpenThread).not.toHaveBeenCalled();
    send(win, { source: "freddai-board", nonce, type: "link", href: "freddai://thread/t1" });
    expect(onOpenThread).toHaveBeenCalledWith("t1");
    send(win, { source: "freddai-board", nonce, type: "link", href: "freddai://board/p2" });
    expect(onOpenBoard).toHaveBeenCalledWith("p2");
    // Board HTML written before the rename still contains freddai://page/<id>.
    send(win, { source: "freddai-board", nonce, type: "link", href: "freddai://page/page_0123456789ab" });
    expect(onOpenBoard).toHaveBeenLastCalledWith("page_0123456789ab");
  });
  it("calls onEscape only for an accepted escape message; the fallback bridge listens for trusted Escape only", () => {
    const onEscape = vi.fn();
    render(<BoardFrame html="<html><head></head><body>hi</body></html>" title="T" onEscape={onEscape} />);
    const iframe = screen.getByTitle("T") as HTMLIFrameElement;
    const nonce = nonceOf(iframe), win = iframe.contentWindow;
    expect(iframe.srcdoc).toContain('e.isTrusted||e.key!=="Escape"');
    expect(iframe.srcdoc.match(/e\.key/g)).toHaveLength(1);
    send(win, { source: "freddai-board", nonce: "wrong", type: "escape" });
    send({}, { source: "freddai-board", nonce, type: "escape" });
    send(win, { source: "evil", nonce, type: "escape" });
    expect(onEscape).not.toHaveBeenCalled();
    send(win, { source: "freddai-board", nonce, type: "escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
  it("shows a non-modal notice for blocked links", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<BoardFrame html="<p>x</p>" title="T" />);
    const iframe = screen.getByTitle("T") as HTMLIFrameElement;
    send(iframe.contentWindow, { source: "freddai-board", nonce: nonceOf(iframe), type: "link", href: "javascript:alert(1)" });
    expect(screen.getByRole("status").textContent).toContain("Link blocked: javascript");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("BoardFrame inside the app", () => {
  beforeEach(() => tauri.isTauri.mockReturnValue(true));
  it("uses the sandboxed host frame and drops it on unmount", async () => {
    tauri.invoke.mockImplementation(async (cmd: string) => cmd === "board_frame_put" ? { url: "boardframe://abc/" } : undefined);
    const { unmount } = render(<BoardFrame html="<p>x</p>" title="T" />);
    const iframe = await screen.findByTitle("T") as HTMLIFrameElement;
    expect(iframe.getAttribute("src")).toBe("boardframe://abc/");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.hasAttribute("srcdoc")).toBe(false);
    expect(tauri.invoke).toHaveBeenCalledWith("board_frame_put", expect.objectContaining({ html: "<p>x</p>", nonce: expect.stringMatching(/^[A-Za-z0-9_-]{24,}$/) }));
    unmount();
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith("board_frame_drop", { url: "boardframe://abc/" }));
  });
  it("shows an error, never a srcDoc fallback, when board_frame_put fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    tauri.invoke.mockRejectedValue("no frame server");
    render(<BoardFrame html="<p>x</p>" title="T" />);
    expect((await screen.findByRole("alert")).textContent).toBe("Could not display this board: no frame server");
    expect(screen.queryByTitle("T")).toBeNull();
    warn.mockRestore();
  });
});

describe("boardColorScheme", () => {
  const root = (appearance: string | undefined, dark = false) => ({ dataset: { freddaiAppearance: appearance } as DOMStringMap, classList: { contains: () => dark } });
  it("follows the app appearance attribute", () => {
    expect(boardColorScheme(root("light"))).toBe("light");
    expect(boardColorScheme(root("dark"))).toBe("dark");
  });
  it("falls back to the dark class, then light", () => {
    expect(boardColorScheme(root(undefined, true))).toBe("dark");
    expect(boardColorScheme(root(undefined))).toBe("light");
  });
});
