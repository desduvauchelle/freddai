import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), close: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke, isTauri: () => true }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ close: bridge.close, onDragDropEvent: async () => () => {} }) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("./BoardFrame", () => ({ BoardFrame: ({ html, title, onOpenThread }: { html: string; title: string; onOpenThread?: (id: string) => void }) =>
  <div data-testid="board-frame" aria-label={title}>{html}<button onClick={() => onOpenThread?.("t1")}>thread link</button></div> }));
import { BoardWindow } from "./BoardWindow";
import { makeBoard } from "./boards-test-utils";

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
HTMLElement.prototype.scrollIntoView = vi.fn();
HTMLElement.prototype.hasPointerCapture = () => false;
HTMLElement.prototype.releasePointerCapture = vi.fn();
HTMLElement.prototype.setPointerCapture = vi.fn();

let listed = [makeBoard()];
let html = "<p>first</p>";
beforeEach(() => {
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  listed = [makeBoard()]; html = "<p>first</p>";
  bridge.invoke.mockReset().mockImplementation(async (command: string, args?: { id?: string }) => {
    if (command === "boards_list") return { boards: listed, revision: 1 };
    if (command === "boards_get") return { board: listed.find(b => b.id === args?.id), html };
    return null;
  });
  bridge.close.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });

describe("BoardWindow", () => {
  it("renders only the board: no sidebar, hub, back, or new-window button", async () => {
    render(<BoardWindow boardId="p1" />);
    expect((await screen.findByTestId("board-frame")).textContent).toContain("first");
    expect(screen.getByRole("heading", { name: "Pipeline" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Back|Close)/ })).toBeNull();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(document.querySelector(".native-sidebar, .thread-list")).toBeNull();
  });

  it("shows the new version when the board is updated", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<BoardWindow boardId="p1" />);
    await waitFor(() => expect(screen.getByTestId("board-frame").textContent).toContain("first"));
    listed = [makeBoard({ version: 3 })]; html = "<p>second</p>";
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    await waitFor(() => expect(screen.getByTestId("board-frame").textContent).toContain("second"));
  });

  it("says so when the board no longer exists", async () => {
    render(<BoardWindow boardId="gone" />);
    expect((await screen.findByRole("alert")).textContent).toBe("This board no longer exists.");
  });

  it("opens a thread link in a thread window and shows a failure", async () => {
    render(<BoardWindow boardId="p1" />);
    await screen.findByTestId("board-frame");
    await userEvent.click(screen.getByRole("button", { name: "thread link" }));
    expect(bridge.invoke).toHaveBeenCalledWith("open_thread_window", { session: "t1" });
    bridge.invoke.mockImplementationOnce(async () => { throw "Thread no longer exists"; });
    await userEvent.click(screen.getByRole("button", { name: "thread link" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not open the thread: Thread no longer exists");
  });
});
