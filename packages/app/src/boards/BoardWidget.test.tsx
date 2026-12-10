import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
import { BoardWidget } from "./BoardWidget";
import { DashboardWidgets, pinnedWidgetBoards } from "./DashboardWidgets";
import type { BoardMeta, BoardsClient } from "./boards-api";
import { makeBoard } from "./boards-test-utils";

afterEach(() => cleanup());

const pin = (size: "small" | "medium" | "large", pinnedAt: string) => ({ size, pinnedAt });
function client(over: Partial<BoardsClient> = {}) {
  return {
    list: vi.fn(), refresh: vi.fn(), action: vi.fn(),
    get: vi.fn(async (id: string) => ({ board: makeBoard({ id }), html: `<p>content of ${id}</p>` })),
    pinToDashboard: vi.fn(async () => ({ board: makeBoard() })), unpinFromDashboard: vi.fn(async () => ({ board: makeBoard() })), ...over,
  } as BoardsClient & Record<"get" | "pinToDashboard" | "unpinFromDashboard", ReturnType<typeof vi.fn>>;
}
const frame = (_title: string) => (document.querySelector("iframe") as HTMLIFrameElement | null)?.srcdoc ?? "";

describe("BoardWidget", () => {
  it("renders title, scope pill, status and the live board", async () => {
    const board = makeBoard({ title: "Sales", scope: { kind: "project", id: "pr" }, scopeLabel: "LiveCase", dashboard: pin("medium", "2026-01-01T00:00:00Z") });
    render(<BoardWidget board={board} client={client()} onChanged={vi.fn()} onOpen={vi.fn()} scopeColor="#c2410c" />);
    expect(screen.getByRole("heading", { name: "Sales" })).toBeTruthy();
    expect(document.querySelector(".project-pill-name")?.textContent).toBe("LiveCase");
    expect((document.querySelector(".board-widget-status") as HTMLElement).textContent).toMatch(/ago|just now/);
    await waitFor(() => expect(frame("Sales")).toContain("content of p1"));
    expect((document.querySelector(".board-widget-body") as HTMLElement).style.height).toBe("380px");
  });

  it("shows failure status and a visible load error with Retry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = client({ get: vi.fn().mockRejectedValueOnce(new Error("disk gone")).mockResolvedValue({ board: makeBoard(), html: "<p>back</p>" }) } as never);
    render(<BoardWidget board={makeBoard({ status: "failed", statusDetail: { reason: "x" }, dashboard: pin("small", "2026-01-01T00:00:00Z") })} client={c} onChanged={vi.fn()} onOpen={vi.fn()} />);
    expect((document.querySelector(".board-widget-status") as HTMLElement).textContent).toBe("Refresh failed");
    expect((await screen.findByText(/Could not load this board: disk gone/)).closest("[role=alert]")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(frame("Pipeline")).toContain("back"));
  });

  it("resizes through the client keeping the contract payload, then reloads the list", async () => {
    const c = client(), onChanged = vi.fn();
    render(<BoardWidget board={makeBoard({ dashboard: pin("small", "2026-01-01T00:00:00Z") })} client={c} onChanged={onChanged} onOpen={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Small" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Large" }));
    expect(c.pinToDashboard).toHaveBeenCalledWith("p1", "large");
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect((document.querySelector(".board-widget-body") as HTMLElement).style.height).toBe("600px");
  });

  it("surfaces a resize error and reverts the size", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = client({ pinToDashboard: vi.fn().mockRejectedValue(new Error("Archived boards cannot be pinned")) } as never);
    render(<BoardWidget board={makeBoard({ dashboard: pin("small", "2026-01-01T00:00:00Z") })} client={c} onChanged={vi.fn()} onOpen={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Medium" }));
    expect((await screen.findByText("Archived boards cannot be pinned")).closest("[role=alert]")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Small" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("unpins and opens the board", async () => {
    const c = client(), onOpen = vi.fn(), onChanged = vi.fn();
    render(<BoardWidget board={makeBoard({ dashboard: pin("medium", "2026-01-01T00:00:00Z") })} client={c} onChanged={onChanged} onOpen={onOpen} />);
    await userEvent.click(screen.getByRole("button", { name: "Open board" }));
    expect(onOpen).toHaveBeenCalledWith("p1");
    await userEvent.click(screen.getByRole("button", { name: "Unpin from Home" }));
    expect(c.unpinFromDashboard).toHaveBeenCalledWith("p1");
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("reloads html when the version changes, not on a poll that only bumps checkedAt", async () => {
    const c = client();
    const b = makeBoard({ dashboard: pin("medium", "2026-01-01T00:00:00Z") });
    const { rerender } = render(<BoardWidget board={b} client={c} onChanged={vi.fn()} onOpen={vi.fn()} />);
    await waitFor(() => expect(c.get).toHaveBeenCalledTimes(1));
    rerender(<BoardWidget board={{ ...b, checkedAt: b.checkedAt + 1000 }} client={c} onChanged={vi.fn()} onOpen={vi.fn()} />);
    expect(c.get).toHaveBeenCalledTimes(1);
    rerender(<BoardWidget board={{ ...b, version: 3, hash: "h3" }} client={c} onChanged={vi.fn()} onOpen={vi.fn()} />);
    await waitFor(() => expect(c.get).toHaveBeenCalledTimes(2));
  });
});

describe("DashboardWidgets", () => {
  const boards: BoardMeta[] = [
    makeBoard({ id: "b", title: "Second", dashboard: pin("small", "2026-02-01T00:00:00Z") }),
    makeBoard({ id: "a", title: "First", dashboard: pin("large", "2026-01-01T00:00:00Z") }),
    makeBoard({ id: "x", title: "Archived", archived: true, dashboard: pin("small", "2025-01-01T00:00:00Z") }),
    makeBoard({ id: "n", title: "Not pinned" }),
  ];
  it("lists pinned, non-archived boards by pinnedAt ascending", async () => {
    expect(pinnedWidgetBoards(boards).map(b => b.id)).toEqual(["a", "b"]);
    render(<DashboardWidgets boards={boards} client={client()} onChanged={vi.fn()} onOpen={vi.fn()} />);
    expect(screen.getAllByRole("heading").map(h => h.textContent)).toEqual(["First", "Second"]);
    expect(screen.queryByText("Archived")).toBeNull();
    expect(screen.queryByText("Not pinned")).toBeNull();
  });
  it("renders nothing when no board is pinned", () => {
    const { container } = render(<DashboardWidgets boards={[boards[3], boards[2]]} client={client()} onChanged={vi.fn()} onOpen={vi.fn()} />);
    expect(container.innerHTML).toBe("");
  });
});
