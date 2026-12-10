import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
import { BoardView } from "./BoardView";
import type { BoardsClient } from "./boards-api";
import { makeBoard } from "./boards-test-utils";

afterEach(() => cleanup());
const client = (over: Partial<BoardsClient> = {}) => ({
  list: vi.fn(), refresh: vi.fn(), action: vi.fn(), get: vi.fn(async () => ({ board: makeBoard(), html: "<p>x</p>" })),
  pinToDashboard: vi.fn(async () => ({ board: makeBoard() })), unpinFromDashboard: vi.fn(async () => ({ board: makeBoard() })), ...over,
}) as BoardsClient & Record<"pinToDashboard" | "unpinFromDashboard", ReturnType<typeof vi.fn>>;

describe("BoardView Pin to Home", () => {
  it("pins an unpinned board", async () => {
    const c = client(), onChanged = vi.fn();
    render(<BoardView board={makeBoard()} client={c} desktop onBack={vi.fn()} onChanged={onChanged} />);
    await userEvent.click(screen.getByRole("button", { name: "Pin to Home" }));
    expect(c.pinToDashboard).toHaveBeenCalledWith("p1");
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });
  it("unpins a pinned board", async () => {
    const c = client();
    render(<BoardView board={makeBoard({ dashboard: { size: "medium", pinnedAt: "2026-01-01T00:00:00Z" } })} client={c} desktop onBack={vi.fn()} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Unpin from Home" }));
    expect(c.unpinFromDashboard).toHaveBeenCalledWith("p1");
  });
  it("shows the host's error when pinning fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = client({ pinToDashboard: vi.fn().mockRejectedValue(new Error("Archived boards cannot be pinned")) } as never);
    render(<BoardView board={makeBoard()} client={c} desktop onBack={vi.fn()} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Pin to Home" }));
    expect((await screen.findByText("Archived boards cannot be pinned")).getAttribute("role")).toBe("alert");
  });
  it("hides the toggle for archived boards and off the desktop", () => {
    const { rerender } = render(<BoardView board={makeBoard({ archived: true })} client={client()} desktop onBack={vi.fn()} onChanged={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /Home/ })).toBeNull();
    rerender(<BoardView board={makeBoard()} client={client()} onBack={vi.fn()} onChanged={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /Home/ })).toBeNull();
  });
});
