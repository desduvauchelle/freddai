import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
import { BoardView } from "./BoardView";
import { BoardChatSplit } from "./BoardChatSplit";
import { boardChatProject, latestBoardThread, type BoardChatHost, type BoardComposerContext } from "./board-chat";
import type { BoardsClient } from "./boards-api";
import { makeBoard } from "./boards-test-utils";

HTMLElement.prototype.scrollIntoView = vi.fn();
HTMLElement.prototype.hasPointerCapture = () => false;
HTMLElement.prototype.releasePointerCapture = vi.fn();
HTMLElement.prototype.setPointerCapture = vi.fn();

let resize: (width: number) => void = () => {};
function stubResizeObserver(initial: number) {
  vi.stubGlobal("ResizeObserver", class {
    cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.cb = cb; resize = width => this.cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    observe() {} unobserve() {} disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: initial } as DOMRect);
}
/** jsdom has no layout: a region is on screen unless it (or an ancestor) carries the hidden attribute. */
const shown = (el: Element) => !el.closest("[hidden]");
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function client() {
  return { list: vi.fn(), get: vi.fn(async () => ({ board: makeBoard(), html: "<p>content</p>" })), refresh: vi.fn(), action: vi.fn() } as unknown as BoardsClient & { get: ReturnType<typeof vi.fn> };
}
const props = { onBack: vi.fn(), onChanged: vi.fn() };
/** Stand-in for the host's real composer: types text, and on Send runs the launch through `context.submit` like the real one does. */
function StubComposer({ context, launch }: { context: BoardComposerContext; launch: (board: BoardComposerContext["board"], text: string) => Promise<string> }) {
  const [text, setText] = useState("");
  return <form onSubmit={e => { e.preventDefault(); void context.submit(() => launch(context.board, text)).then(ok => { if (ok) setText(""); }); }}>
    <textarea aria-label="Message about this board" placeholder={context.placeholder} value={text} disabled={context.busy} onChange={e => setText(e.target.value)} />
    <button type="submit" disabled={context.busy}>Send</button>
  </form>;
}
function host(over: Partial<BoardChatHost> = {}, launch = vi.fn(async (_board: BoardComposerContext["board"], _text: string) => "t-new")): BoardChatHost & { launch: typeof launch } {
  return { threadFor: () => null, launch, renderComposer: (context: BoardComposerContext) => <StubComposer context={context} launch={launch} />, renderThread: (id: string) => <div data-testid="thread">thread {id}</div>, ...over } as never;
}
function split(h: BoardChatHost, c = client(), board = makeBoard()) {
  return <BoardChatSplit board={board} host={h} renderBoard={chat => <BoardView board={board} client={c} {...props} {...chat} />} />;
}

describe("BoardView Chat button", () => {
  it("is shown only with onChat, and calls it", async () => {
    stubResizeObserver(0);
    const { rerender } = render(<BoardView board={makeBoard()} client={client()} {...props} />);
    expect(screen.queryByRole("button", { name: "Chat about this board" })).toBeNull();
    const onChat = vi.fn();
    rerender(<BoardView board={makeBoard()} client={client()} {...props} onChat={onChat} chatOpen={false} />);
    const button = screen.getByRole("button", { name: "Chat about this board" });
    expect(button.textContent).toContain("Chat");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(button);
    expect(onChat).toHaveBeenCalledTimes(1);
    rerender(<BoardView board={makeBoard()} client={client()} {...props} onChat={onChat} chatOpen />);
    expect(screen.getByRole("button", { name: "Chat about this board" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("BoardChat watchThread", () => {
  it("watches the shown thread on mount, the launched one after a launch, and clears on unmount", async () => {
    stubResizeObserver(1000);
    const watchThread = vi.fn();
    const existing = render(split(host({ threadFor: () => "t-old", watchThread })));
    await userEvent.click(await screen.findByRole("button", { name: "Chat about this board" }));
    await waitFor(() => expect(watchThread).toHaveBeenCalledWith(expect.any(String), "t-old"));
    const owner = watchThread.mock.calls.find(c => c[1] === "t-old")![0];
    existing.unmount();
    expect(watchThread).toHaveBeenLastCalledWith(owner, null);
    cleanup();

    const fresh = vi.fn();
    render(split(host({ watchThread: fresh })));
    await userEvent.click(await screen.findByRole("button", { name: "Chat about this board" }));
    await userEvent.type(await screen.findByRole("textbox", { name: "Message about this board" }), "hello");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(fresh).toHaveBeenCalledWith(expect.any(String), "t-new"));
  });
});

describe("BoardChatSplit", () => {
  it("wide: shows the board and the chat side by side, no tabs", async () => {
    stubResizeObserver(1000);
    render(split(host()));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getByTitle("Pipeline")).toBeTruthy();
    expect(shown(screen.getByRole("region", { name: "Pipeline" }))).toBe(true);
    expect(shown(screen.getByRole("region", { name: "Board chat" }))).toBe(true);
    expect(screen.getByTestId("board-chat-split").getAttribute("data-layout")).toBe("wide");
  });

  it("narrow: Board | Chat tabs, lands on Chat, switches back, and keeps the board mounted (no reload)", async () => {
    stubResizeObserver(500);
    const c = client();
    render(split(host(), c));
    await waitFor(() => expect(c.get).toHaveBeenCalledTimes(1));
    const frame = await screen.findByTitle("Pipeline");
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    const tabs = screen.getByRole("tablist");
    expect(within(tabs).getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true");
    expect(shown(screen.getByRole("region", { name: "Board chat" }))).toBe(true);
    expect(shown(screen.getByRole("region", { name: "Pipeline", hidden: true }))).toBe(false);
    await userEvent.click(within(tabs).getByRole("tab", { name: "Board" }));
    expect(shown(screen.getByRole("region", { name: "Pipeline" }))).toBe(true);
    expect(shown(screen.getByRole("region", { name: "Board chat", hidden: true }))).toBe(false);
    expect(screen.getByTitle("Pipeline")).toBe(frame);
    expect(c.get).toHaveBeenCalledTimes(1);
  });

  it("follows the panel width as it changes", async () => {
    stubResizeObserver(500);
    render(split(host()));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    expect(screen.getByRole("tablist")).toBeTruthy();
    act(() => resize(1000));
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("empty state names the board, shows the hint, and the close button collapses the chat", async () => {
    stubResizeObserver(1000);
    render(split(host()));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    expect(screen.getByRole("heading", { name: "Chat about Pipeline" })).toBeTruthy();
    expect(screen.getByText("Ask about what this board shows, or ask Freddy to update or fix it.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Close chat" }));
    expect(screen.queryByRole("region", { name: "Board chat" })).toBeNull();
  });

  it("sending launches a new thread with exactly the typed text, then shows that conversation", async () => {
    stubResizeObserver(1000);
    const h = host();
    render(split(h));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Message about this board" }), "why is this red?");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(h.launch).toHaveBeenCalledTimes(1));
    expect(h.launch.mock.calls[0][0].id).toBe("p1");
    expect(h.launch.mock.calls[0][1]).toBe("why is this red?");
    expect(await screen.findByTestId("thread")).toBeTruthy();
    expect(screen.getByTestId("thread").textContent).toBe("thread t-new");
  });

  it("shows a launch failure inline and keeps the typed text", async () => {
    stubResizeObserver(1000);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = host({}, vi.fn(async () => { throw new Error("No agent account"); }));
    render(split(h));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    const box = screen.getByRole("textbox", { name: "Message about this board" });
    await userEvent.type(box, "hello");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not start the chat: No agent account");
    expect((box as HTMLTextAreaElement).value).toBe("hello");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("board_chat.launch_failed"));
  });

  it("shows the existing thread for this board instead of the empty composer, and New chat goes back to the composer", async () => {
    stubResizeObserver(1000);
    render(split(host({ threadFor: (id: string) => id === "p1" ? "t-existing" : null })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    expect(screen.getByTestId("thread").textContent).toBe("thread t-existing");
    expect(screen.queryByRole("textbox", { name: "Message about this board" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(screen.getByRole("textbox", { name: "Message about this board" })).toBeTruthy();
  });

  it("call button: with a thread it calls startCall with that thread id; hidden when the host cannot call", async () => {
    stubResizeObserver(1000);
    const startCall = vi.fn(async (_id: string) => {});
    const { unmount } = render(split(host({ threadFor: () => "t-existing", startCall })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    await userEvent.click(screen.getByRole("button", { name: "Start a call" }));
    expect(startCall).toHaveBeenCalledWith("t-existing");
    unmount();
    render(split(host({ threadFor: () => "t-existing" })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    expect(screen.queryByRole("button", { name: "Start a call" })).toBeNull();
  });

  it("threadHasCall: the header call button is hidden when a thread is shown, but kept in the empty state", async () => {
    stubResizeObserver(1000);
    const startCall = vi.fn(async (_id: string) => {});
    const launchForCall = vi.fn(async (_board: BoardComposerContext["board"]) => "t-call");
    const { unmount } = render(split(host({ threadFor: () => "t-existing", startCall, threadHasCall: true })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    expect(await screen.findByTestId("thread")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start a call" })).toBeNull();
    unmount();
    render(split(host({ startCall, launchForCall, threadHasCall: true })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    expect(screen.getByRole("button", { name: "Start a call" })).toBeTruthy();
  });

  it("call button in the empty state launches the board's thread first, then calls on it; hidden without launchForCall", async () => {
    stubResizeObserver(1000);
    const order: string[] = [];
    const launchForCall = vi.fn(async (_board: BoardComposerContext["board"]) => { order.push("launch"); return "t-call"; });
    const startCall = vi.fn(async (_id: string) => { order.push("call"); });
    const { unmount } = render(split(host({ startCall, launchForCall })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    await userEvent.click(screen.getByRole("button", { name: "Start a call" }));
    await waitFor(() => expect(startCall).toHaveBeenCalledWith("t-call"));
    expect(launchForCall.mock.calls[0][0].id).toBe("p1");
    expect(order).toEqual(["launch", "call"]);
    expect((await screen.findByTestId("thread")).textContent).toBe("thread t-call");
    unmount();
    render(split(host({ startCall })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    expect(screen.queryByRole("button", { name: "Start a call" })).toBeNull();
  });

  it("a failed call is loud: logged and shown inline, in the empty state and with a thread", async () => {
    stubResizeObserver(1000);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { unmount } = render(split(host({ startCall: vi.fn(async () => {}), launchForCall: vi.fn(async () => { throw new Error("No agent account"); }) })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    await userEvent.click(screen.getByRole("button", { name: "Start a call" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not start the call: No agent account");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("board_chat.call_failed"));
    unmount();
    render(split(host({ threadFor: () => "t-existing", startCall: vi.fn(async () => { throw new Error("Voice is off"); }) })));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    await userEvent.click(screen.getByRole("button", { name: "Start a call" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not start the call: Voice is off");
  });

  it("keeps refetching the board html when its version changes with the chat open", async () => {
    stubResizeObserver(1000);
    const c = client();
    const h = host();
    const view = (version: number) => split(h, c, makeBoard({ version }));
    const { rerender } = render(view(2));
    await userEvent.click(screen.getByRole("button", { name: "Chat about this board" }));
    await waitFor(() => expect(c.get).toHaveBeenCalledTimes(1));
    rerender(view(3));
    await waitFor(() => expect(c.get).toHaveBeenCalledTimes(2));
    expect(shown(screen.getByRole("region", { name: "Board chat" }))).toBe(true);
  });
});

describe("board chat helpers", () => {
  it("picks the newest thread of the board", () => {
    expect(latestBoardThread([{ id: "a", board: "b1", updated: 1 }, { id: "b", board: "b1", updated: 5 }, { id: "c", board: "b2", updated: 9 }, { id: "d", updated: 10 }], "b1")).toBe("b");
    expect(latestBoardThread([], "b1")).toBeNull();
  });
  it("runs project boards in their project, else the refresh project, else Master Chief", () => {
    expect(boardChatProject(makeBoard({ scope: { kind: "project", id: "pp" } }), "chief")).toBe("pp");
    expect(boardChatProject(makeBoard({ scope: { kind: "global" } }), "chief")).toBe("proj");
    expect(boardChatProject(makeBoard({ scope: { kind: "workspace", id: "w" }, refresh: null }), "chief")).toBe("chief");
    expect(boardChatProject(makeBoard({ refresh: null }), undefined)).toBeNull();
  });
});
