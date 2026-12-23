import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";

const tauri = vi.hoisted(() => ({ isTauri: vi.fn(() => false), invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => tauri);
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
import freddaiApiSource from "../../../board-kit/src/freddai-api.js?raw";
import { BoardFrame, acceptBoardMessage, applyRootAppearance, injectBridge, makeNonce, boardColorScheme } from "./BoardFrame";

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
    expect(iframe.srcdoc.slice(0, iframe.srcdoc.indexOf("text/tailwindcss")).match(/e\.key/g)).toHaveLength(1); // the bridge only; the kit runtime follows
    send(win, { source: "freddai-board", nonce: "wrong", type: "escape" });
    send({}, { source: "freddai-board", nonce, type: "escape" });
    send(win, { source: "evil", nonce, type: "escape" });
    expect(onEscape).not.toHaveBeenCalled();
    send(win, { source: "freddai-board", nonce, type: "escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
  it("fallback bridge does not post escape while a kit dialog is open", () => {
    render(<BoardFrame html="<html><head></head><body>hi</body></html>" title="D" />);
    const srcdoc = (screen.getByTitle("D") as HTMLIFrameElement).srcdoc;
    const bridge = srcdoc.slice(srcdoc.indexOf("<script>") + 8, srcdoc.indexOf("</script>"));
    expect(bridge.indexOf('document.querySelector(".dialog:not([hidden])")')).toBeGreaterThan(bridge.indexOf("e.isTrusted"));
    expect(bridge.indexOf('document.querySelector(".dialog:not([hidden])")')).toBeLessThan(bridge.indexOf('post({type:"escape"})'));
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

describe("board kit and appearance", () => {
  const setAppearance = (appearance: string, theme?: string) => act(() => {
    document.documentElement.dataset.freddaiAppearance = appearance;
    if (theme) document.documentElement.dataset.freddaiTheme = theme; else delete document.documentElement.dataset.freddaiTheme;
  });
  afterEach(() => { delete document.documentElement.dataset.freddaiAppearance; delete document.documentElement.dataset.freddaiTheme; });

  it("injects the kit after the bridge, inside <head>, and sets the root appearance in the dev path", () => {
    const out = injectBridge("<!doctype html><html lang=\"en\" class=\"x dark\"><head><style>.a{}</style></head><body></body></html>", "n", { appearance: "light", theme: "slate" });
    expect(out).toContain('<html lang="en" class="x" data-freddai-appearance="light" data-freddai-theme="slate"><head><script>');
    expect(out.indexOf("freddai-host")).toBeLessThan(out.indexOf("text/tailwindcss"));
    expect(out.indexOf("text/tailwindcss")).toBeLessThan(out.indexOf(".a{}"));
  });
  it("creates or merges <html> without breaking the doctype", () => {
    expect(applyRootAppearance("<!doctype html><p>x</p>", { appearance: "dark" })).toBe('<!doctype html><html class="dark" data-freddai-appearance="dark"><p>x</p>');
    expect(applyRootAppearance("<HTML data-freddai-theme='old' data-x='a>b'>", { appearance: "dark", theme: "bad theme" })).toBe('<html data-x=\'a>b\' class="dark" data-freddai-appearance="dark">');
  });
  it("first paint uses the app appearance (dev path)", () => {
    setAppearance("dark", "parchment");
    render(<BoardFrame html="<html><head></head><body>hi</body></html>" title="T" />);
    expect((screen.getByTitle("T") as HTMLIFrameElement).srcdoc).toContain('class="dark" data-freddai-appearance="dark" data-freddai-theme="parchment"');
  });
  it("posts a theme message on appearance change without reloading the frame (dev path)", () => {
    setAppearance("light");
    render(<BoardFrame html="<html><head></head><body>hi</body></html>" title="T" />);
    const iframe = screen.getByTitle("T") as HTMLIFrameElement;
    const srcdoc = iframe.srcdoc;
    const post = vi.spyOn(iframe.contentWindow!, "postMessage");
    setAppearance("dark", "slate");
    return waitFor(() => expect(post).toHaveBeenCalledWith({ source: "freddai-host", type: "theme", appearance: "dark", theme: "slate" }, "*")).then(() => {
      expect(screen.getByTitle("T")).toBe(iframe);
      expect(iframe.srcdoc).toBe(srcdoc);
      expect(JSON.stringify(post.mock.calls)).not.toMatch(/nonce/);
    });
  });
  it("posts the theme again when the board reports ready", () => {
    setAppearance("dark");
    render(<BoardFrame html="<html><head></head><body>hi</body></html>" title="T" />);
    const iframe = screen.getByTitle("T") as HTMLIFrameElement;
    const post = vi.spyOn(iframe.contentWindow!, "postMessage");
    const nonce = /var N="([^"]+)"/.exec(iframe.srcdoc)![1];
    act(() => { window.dispatchEvent(new MessageEvent("message", { source: iframe.contentWindow as Window, data: { source: "freddai-board", nonce, type: "ready" } })); });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "theme", appearance: "dark" }), "*");
  });
  it("in the app: passes appearance to board_frame_put once and only posts (never re-puts) on change", async () => {
    tauri.isTauri.mockReturnValue(true);
    tauri.invoke.mockImplementation(async (cmd: string) => cmd === "board_frame_put" ? { url: "freddai-board://localhost/abc" } : undefined);
    setAppearance("light", "rose");
    render(<BoardFrame html="<p>x</p>" title="T" />);
    const iframe = await screen.findByTitle("T") as HTMLIFrameElement;
    expect(tauri.invoke).toHaveBeenCalledWith("board_frame_put", expect.objectContaining({ appearance: "light", theme: "rose" }));
    const post = vi.spyOn(iframe.contentWindow!, "postMessage");
    setAppearance("dark");
    await waitFor(() => expect(post).toHaveBeenCalledWith({ source: "freddai-host", type: "theme", appearance: "dark", theme: null }, "*"));
    expect(tauri.invoke.mock.calls.filter(c => c[0] === "board_frame_put")).toHaveLength(1);
    expect(tauri.invoke.mock.calls.filter(c => c[0] === "board_frame_drop")).toHaveLength(0);
    expect(screen.getByTitle("T")).toBe(iframe);
  });
});

describe("board storage (window.freddai)", () => {
  const nonceOf = (iframe: HTMLIFrameElement) => /var N="([^"]+)"/.exec(iframe.srcdoc)![1];
  const html = "<html><head></head><body>hi</body></html>";
  const posted = (win: Window) => vi.spyOn(win, "postMessage").mockImplementation(() => {});
  const send = (source: unknown, data: unknown) => act(() => { window.dispatchEvent(new MessageEvent("message", { source: source as Window, data })); });
  const dataMsg = (nonce: string, over: Record<string, unknown> = {}) => ({ source: "freddai-board", nonce, type: "data", id: "d1", op: "set", args: { key: "k", value: 1 }, ...over });

  it("accepts only well-formed data messages", () => {
    const frame = {}, nonce = "n".repeat(32), ok = dataMsg(nonce);
    expect(acceptBoardMessage({ source: frame, data: ok }, frame, nonce)).toMatchObject({ type: "data", id: "d1", op: "set", args: { key: "k", value: 1 } });
    for (const bad of [{ id: 3 }, { id: "" }, { id: "x".repeat(101) }, { op: "drop_table" }, { op: 1 }, { args: null }, { args: [] }, { args: "x" }, { nonce: "other" }])
      expect(acceptBoardMessage({ source: frame, data: dataMsg(nonce, bad) }, frame, nonce)).toBeNull();
  });
  it("calls the client with the host-supplied board id and posts the result back", async () => {
    const data = vi.fn(async () => ({ key: "k", updatedAt: 5 }));
    render(<BoardFrame html={html} title="D" boardId="board_real" client={{ data }} />);
    const iframe = screen.getByTitle("D") as HTMLIFrameElement, win = iframe.contentWindow!, spy = posted(win);
    await act(async () => { send(win, dataMsg(nonceOf(iframe), { args: { key: "k", value: 1 }, boardId: "board_evil" })); });
    expect(data).toHaveBeenCalledWith("board_real", "set", { key: "k", value: 1 });
    expect(spy).toHaveBeenCalledWith({ source: "freddai-host", type: "data-result", id: "d1", ok: true, result: { key: "k", updatedAt: 5 } }, "*");
  });
  it("posts ok:false and logs board_data_failed when the client rejects", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const data = vi.fn(async () => { throw new Error("Board storage is full"); });
    render(<BoardFrame html={html} title="D" boardId="b1" client={{ data }} />);
    const iframe = screen.getByTitle("D") as HTMLIFrameElement, win = iframe.contentWindow!, spy = posted(win);
    await act(async () => { send(win, dataMsg(nonceOf(iframe), { id: "d2", op: "get", args: { key: "k" } })); });
    expect(spy).toHaveBeenCalledWith({ source: "freddai-host", type: "data-result", id: "d2", ok: false, error: "Board storage is full" }, "*");
    expect(err).toHaveBeenCalledWith("[boards] board_data_failed", JSON.stringify({ event: "board_data_failed", boardId: "b1", op: "get", error: "Board storage is full" }));
    err.mockRestore();
  });
  it("ignores data messages with a wrong nonce or from another window", async () => {
    const data = vi.fn(async () => ({}));
    render(<BoardFrame html={html} title="D" boardId="b1" client={{ data }} />);
    const iframe = screen.getByTitle("D") as HTMLIFrameElement, win = iframe.contentWindow!, spy = posted(win);
    await act(async () => { send(win, dataMsg("wrong")); send({}, dataMsg(nonceOf(iframe))); send(win, { ...dataMsg(nonceOf(iframe)), source: "evil" }); });
    expect(data).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });
  it("tells a board without an id or client that previews cannot store data", async () => {
    render(<BoardFrame html={html} title="D" />);
    const iframe = screen.getByTitle("D") as HTMLIFrameElement, win = iframe.contentWindow!, spy = posted(win);
    await act(async () => { send(win, dataMsg(nonceOf(iframe))); });
    expect(spy).toHaveBeenCalledWith({ source: "freddai-host", type: "data-result", id: "d1", ok: false, error: "This board preview can't store data" }, "*");
  });
  it("embeds the freddai API in the dev bridge", () => {
    expect(injectBridge(html, "abc")).toContain("Object.defineProperty(window, \"freddai\"");
  });

  describe("in-board API (the shared source, run against a fake frame)", () => {
    const setup = () => {
      const parent = { name: "parent" }, listeners: ((e: unknown) => void)[] = [], sent: any[] = [];
      const fakeWindow: any = { parent, addEventListener: (_t: string, fn: (e: unknown) => void) => listeners.push(fn) };
      new Function("send", "window", freddaiApiSource)((type: string, extra: object) => sent.push({ type, ...extra }), fakeWindow);
      const reply = (body: object, source: unknown = parent) => listeners.forEach(fn => fn({ source, data: { source: "freddai-host", type: "data-result", ...body } }));
      return { api: fakeWindow.freddai, sent, reply, fakeWindow };
    };
    it("is frozen and reports storage as available", () => {
      const { api, fakeWindow } = setup();
      expect(api.storage.available).toBe(true);
      expect(Object.isFrozen(api) && Object.isFrozen(api.data) && Object.isFrozen(api.files)).toBe(true);
      expect(() => { "use strict"; fakeWindow.freddai = {}; }).toThrow();
    });
    it("data.set resolves with the host result; data.get unwraps value or null", async () => {
      const { api, sent, reply } = setup();
      const p = api.data.set("k", { a: 1 });
      expect(sent[0]).toMatchObject({ type: "data", op: "set", args: { key: "k", value: { a: 1 } } });
      reply({ id: sent[0].id, ok: true, result: { key: "k", updatedAt: 1 } });
      expect(await p).toEqual({ key: "k", updatedAt: 1 });
      const g = api.data.get("missing"); reply({ id: sent[1].id, ok: true, result: { value: null } });
      expect(await g).toBeNull();
      const d = api.data.delete("k"); reply({ id: sent[2].id, ok: true, result: { deleted: true } });
      expect(await d).toBe(true);
      const l = api.data.list("a/"); expect(sent[3].args).toEqual({ prefix: "a/" }); reply({ id: sent[3].id, ok: true, result: { items: [{ key: "a/1", updatedAt: 2 }] } });
      expect(await l).toEqual([{ key: "a/1", updatedAt: 2 }]);
    });
    it("rejects with the host's message, and ignores replies from other windows or unknown ids", async () => {
      const { api, sent, reply } = setup();
      const p = api.sql("select 1"); const caught = p.catch((e: Error) => e);
      reply({ id: sent[0].id, ok: true, result: {} }, { name: "other" });
      reply({ id: "nope", ok: true, result: {} });
      reply({ id: sent[0].id, ok: false, error: "no such table: t" });
      expect(((await caught) as Error).message).toBe("no such table: t");
    });
    it("times out after 60s with a readable error", async () => {
      vi.useFakeTimers();
      try {
        const { api } = setup();
        const caught = api.storage.usage().catch((e: Error) => e);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(((await caught) as Error).message).toBe("Board storage did not answer in 60s (usage)");
      } finally { vi.useRealTimers(); }
    });
    it("files.save base64-encodes strings, typed arrays and large buffers; files.load returns a typed Blob or null", async () => {
      const { api, sent, reply } = setup();
      const s = api.files.save("a.txt", "héllo"); await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0].args).toEqual({ name: "a.txt", base64: btoa(String.fromCharCode(...new TextEncoder().encode("héllo"))), type: "text/plain;charset=utf-8" });
      reply({ id: sent[0].id, ok: true, result: { name: "a.txt", size: 6, type: "text/plain;charset=utf-8", updatedAt: 1 } }); await s;
      const big = new Uint8Array(300_000).map((_, i) => i % 251);
      const b = api.files.save("big.bin", big, { type: "application/x-big" }); await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(Array.from(Buffer.from(sent[1].args.base64, "base64").subarray(0, 4))).toEqual([0, 1, 2, 3]);
      expect(Buffer.from(sent[1].args.base64, "base64").length).toBe(300_000);
      expect(sent[1].args.type).toBe("application/x-big");
      reply({ id: sent[1].id, ok: true, result: {} }); await b;
      const l = api.files.load("a.png"); reply({ id: sent[2].id, ok: true, result: { name: "a.png", size: 3, type: "image/png", updatedAt: 1, base64: btoa("abc") } });
      const blob = (await l) as Blob;
      expect(blob.type).toBe("image/png"); expect(await blob.text()).toBe("abc");
      const none = api.files.load("gone"); reply({ id: sent[3].id, ok: true, result: null });
      expect(await none).toBeNull();
    });
    it("rejects unserializable values and unsupported file data before any message is sent", async () => {
      const { api, sent } = setup();
      await expect(api.data.set("k", undefined)).rejects.toThrow(/JSON-serializable/);
      await expect(api.files.save("x", 42)).rejects.toThrow(/Blob, File/);
      await expect(api.data.get("")).rejects.toThrow(/key/);
      expect(sent).toHaveLength(0);
    });
  });
});
