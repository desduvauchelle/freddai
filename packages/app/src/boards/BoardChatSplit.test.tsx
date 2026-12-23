import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BoardChatSplit, fitsSideBySide } from "./BoardChatSplit";
import type { BoardChatHost } from "./board-chat";
import { makeBoard } from "./boards-test-utils";

HTMLElement.prototype.scrollIntoView = vi.fn();

function stub(width: number) {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width } as DOMRect);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function openChat(width: number, wideAt?: number) {
  stub(width);
  const board = makeBoard();
  const host = { threadFor: () => null, launch: vi.fn(), renderThread: (id: string) => <div>thread {id}</div>, renderComposer: () => <div /> } as unknown as BoardChatHost;
  render(<BoardChatSplit board={board} host={host} wideAt={wideAt} renderBoard={chat => <button onClick={chat.onChat}>Chat</button>} />);
  await userEvent.click(screen.getByRole("button", { name: "Chat" }));
  return screen.getByTestId("board-chat-split");
}

describe("BoardChatSplit layout", () => {
  it("uses tabs on a 500px sheet, even when the wideAt override is low", async () => {
    const root = await openChat(500, 400);
    expect(root.dataset.layout).toBe("narrow");
    expect(screen.getByRole("tablist", { name: "Board and chat" })).toBeTruthy();
  });
  it("goes side by side at 1000px", async () => {
    const root = await openChat(1000);
    expect(root.dataset.layout).toBe("wide");
    expect(screen.queryByRole("tablist")).toBeNull();
  });
  it("uses tabs at 760px with wideAt 700, where the board would be under 420px", async () => {
    const root = await openChat(760, 700);
    expect(root.dataset.layout).toBe("narrow");
    expect(screen.getByRole("tablist", { name: "Board and chat" })).toBeTruthy();
  });
  it("needs board >= 420 after the chat panel", () => {
    expect(fitsSideBySide(799, 700)).toBe(false);
    expect(fitsSideBySide(800, 700)).toBe(true);
  });
});
