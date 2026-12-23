import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("./boards-api", async importOriginal => ({ ...(await importOriginal<typeof import("./boards-api")>()), openBoardWindow: vi.fn(async () => {}) }));
import { BoardWidget } from "./BoardWidget";
import { openBoardWindow } from "./boards-api";
import { DashboardWidgets, pinnedWidgetBoards } from "./DashboardWidgets";
import type { BoardMeta, BoardsClient } from "./boards-api";
import { makeBoard } from "./boards-test-utils";
import { scopedLiveBoards } from "./home-boards";

beforeEach(() => {
  // jsdom has no ResizeObserver; Radix tooltip/menu focus paths construct one.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const pin = (size: "small" | "medium" | "large", pinnedAt: string) => ({ size, pinnedAt });
function client(over: Partial<BoardsClient> = {}) {
  return {
    list: vi.fn(), refresh: vi.fn(), action: vi.fn(),
    get: vi.fn(async (id: string) => ({ board: makeBoard({ id }), html: `<p>content of ${id}</p>` })),
    setScope: vi.fn(), pinToDashboard: vi.fn(async () => ({ board: makeBoard() })), unpinFromDashboard: vi.fn(async () => ({ board: makeBoard() })), ...over,
  } as BoardsClient & Record<"get" | "pinToDashboard" | "unpinFromDashboard", ReturnType<typeof vi.fn>>;
}
const frame = (_title: string) => (document.querySelector("iframe") as HTMLIFrameElement | null)?.srcdoc ?? "";

describe("BoardWidget", () => {
  it("shows only the title in the header (no scope pill, status dot or freshness) over the live board", async () => {
    const board = makeBoard({ title: "Sales", scope: { kind: "project", id: "pr" }, scopeLabel: "LiveCase", dashboard: pin("medium", "2026-01-01T00:00:00Z") });
    render(<BoardWidget board={board} client={client()} onChanged={vi.fn()} onOpen={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Sales" })).toBeTruthy();
    const header = document.querySelector(".board-widget-header") as HTMLElement;
    expect(header.textContent).toBe("Sales");
    expect(header.querySelector(".project-pill, .board-widget-status, .board-widget-dot, .board-widget-meta, [role=status]")).toBeNull();
    expect(screen.queryByText("LiveCase")).toBeNull();
    // Title button and ⋯ trigger sit side by side in the header; neither contains the other.
    const title = screen.getByRole("button", { name: "Sales" }), options = screen.getByRole("button", { name: "Widget options" });
    expect(header.contains(title) && header.contains(options)).toBe(true);
    expect(title.contains(options) || options.contains(title)).toBe(false);
    expect(options.closest(".board-widget-heading")).toBeNull();
    await waitFor(() => expect(frame("Sales")).toContain("content of p1"));
    expect((document.querySelector(".board-widget-body") as HTMLElement).style.height).toBe("380px");
  });

  it("marks a failed board and shows a visible load error with Retry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = client({ get: vi.fn().mockRejectedValueOnce(new Error("disk gone")).mockResolvedValue({ board: makeBoard(), html: "<p>back</p>" }) } as never);
    render(<BoardWidget board={makeBoard({ status: "failed", statusDetail: { reason: "x" }, dashboard: pin("small", "2026-01-01T00:00:00Z") })} client={c} onChanged={vi.fn()} onOpen={vi.fn()} />);
    expect((document.querySelector(".board-widget") as HTMLElement).dataset.tone).toBe("failed");
    expect((document.querySelector(".board-widget-header") as HTMLElement).textContent).toBe("Pipeline");
    expect((await screen.findByText(/Could not load this board: disk gone/)).closest("[role=alert]")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(frame("Pipeline")).toContain("back"));
  });

  const openMenu = async () => { await userEvent.click(screen.getByRole("button", { name: "Widget options" })); };

  const scopeOptions = { workspaces: [{ id: "w1", name: "Work" }, { id: "w2", name: "Home" }], projects: [{ id: "pr1", name: "LiveCase", workspaceId: "w1" }, { id: "pr2", name: "Loose" }] };
  const pinned = (over: Partial<BoardMeta> = {}) => makeBoard({ dashboard: pin("medium", "2026-01-01T00:00:00Z"), refreshable: true, ...over });

  it("is the standard dropdown: vertical text items in the agreed order, unpin first, size radios in one row", async () => {
    render(<BoardWidget board={pinned()} client={client()} scopeOptions={scopeOptions} onChanged={vi.fn()} onOpen={vi.fn()} />);
    await openMenu();
    const menu = screen.getByRole("menu");
    expect(menu.className).not.toContain("board-widget-menu");
    expect(menu.getAttribute("aria-orientation")).not.toBe("horizontal");
    const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).map(i => i.textContent);
    expect(items).toEqual(["Unpin from home", "Open in sidebar", "Open in new window", "Refresh", "Move to…", "Delete board…"]);
    expect(screen.getByRole("radiogroup", { name: "Size" }).querySelectorAll('[role="radio"]').length).toBe(3);
    const sizes = ["Small", "Medium", "Large"].map(n => screen.getByRole("radio", { name: n }));
    expect(sizes.map(x => x.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(sizes.map(x => (x.querySelector("svg.board-widget-size-icon") as SVGElement).style.width)).toEqual(["9px", "12px", "15px"]);
  });

  it("hides Move to… without scope options", async () => {
    render(<BoardWidget board={pinned()} client={client()} onChanged={vi.fn()} onOpen={vi.fn()} />);
    await openMenu();
    expect(screen.queryByRole("menuitem", { name: /Move to/ })).toBeNull();
  });

  it("opens in sidebar and unpins", async () => {
    const c = client(), onOpen = vi.fn(), onChanged = vi.fn();
    render(<BoardWidget board={pinned()} client={c} onChanged={onChanged} onOpen={onOpen} />);
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Open in sidebar" }));
    expect(onOpen).toHaveBeenCalledWith("p1");
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Unpin from home" }));
    expect(c.unpinFromDashboard).toHaveBeenCalledWith("p1");
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("opens in a new window, and shows the error when that fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onOpen = vi.fn();
    render(<BoardWidget board={pinned()} client={client()} onChanged={vi.fn()} onOpen={onOpen} />);
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Open in new window" }));
    expect(openBoardWindow).toHaveBeenCalledWith("p1");
    expect(onOpen).not.toHaveBeenCalled();
    vi.mocked(openBoardWindow).mockRejectedValueOnce(new Error("no such board"));
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Open in new window" }));
    expect((await screen.findByText("no such board")).closest("[role=alert]")).toBeTruthy();
  });

  it("refreshes through the client; disabled when not refreshable or already refreshing", async () => {
    const c = client({ refresh: vi.fn(async () => ({ board: makeBoard() })) } as never), onChanged = vi.fn();
    const { unmount } = render(<BoardWidget board={pinned()} client={c} onChanged={onChanged} onOpen={vi.fn()} />);
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Refresh" }));
    expect(c.refresh).toHaveBeenCalledWith("p1");
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    unmount();
    render(<BoardWidget board={pinned({ refreshable: false })} client={c} onChanged={vi.fn()} onOpen={vi.fn()} />);
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Refresh" }).getAttribute("aria-disabled")).toBe("true");
    cleanup();
    render(<BoardWidget board={pinned({ status: "refreshing" })} client={c} onChanged={vi.fn()} onOpen={vi.fn()} />);
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Refreshing…" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("resizes through the client, then reloads the list; a failure reverts and shows the error", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = client(), onChanged = vi.fn();
    render(<BoardWidget board={makeBoard({ dashboard: pin("small", "2026-01-01T00:00:00Z") })} client={c} onChanged={onChanged} onOpen={vi.fn()} />);
    await openMenu();
    await userEvent.click(screen.getByRole("radio", { name: "Large" }));
    expect(c.pinToDashboard).toHaveBeenCalledWith("p1", "large");
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect((document.querySelector(".board-widget-body") as HTMLElement).style.height).toBe("600px");
    cleanup();
    const bad = client({ pinToDashboard: vi.fn().mockRejectedValue(new Error("Archived boards cannot be pinned")) } as never);
    render(<BoardWidget board={makeBoard({ dashboard: pin("small", "2026-01-01T00:00:00Z") })} client={bad} onChanged={vi.fn()} onOpen={vi.fn()} />);
    await openMenu();
    await userEvent.click(screen.getByRole("radio", { name: "Medium" }));
    expect((await screen.findByText("Archived boards cannot be pinned")).closest("[role=alert]")).toBeTruthy();
    expect((document.querySelector(".board-widget-body") as HTMLElement).style.height).toBe("220px");
  });

  it("moves the board to the chosen scope, with a check on the current one", async () => {
    const setScope = vi.fn(async () => ({ board: makeBoard() })), onChanged = vi.fn();
    const c = client({ setScope } as never);
    render(<BoardWidget board={pinned({ scope: { kind: "workspace", id: "w1" } })} client={c} scopeOptions={scopeOptions} onChanged={onChanged} onOpen={vi.fn()} />);
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Move to…" }));
    const names = (await screen.findAllByRole("menuitem")).map(i => i.textContent).filter(t => ["Global (all workspaces)", "Work", "LiveCase", "Home", "Loose"].includes(t ?? ""));
    expect(names).toEqual(["Global (all workspaces)", "Work", "LiveCase", "Home", "Loose"]);
    expect(screen.getByRole("menuitem", { name: "Work" }).querySelector("svg")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Home" }).querySelector("svg")).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: "LiveCase" }));
    expect(setScope).toHaveBeenCalledWith("p1", { kind: "project", id: "pr1" });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("asks to confirm before deleting, then deletes", async () => {
    const action = vi.fn(async () => ({ deleted: true as const })), onChanged = vi.fn();
    const c = client({ action } as never);
    render(<BoardWidget board={pinned({ title: "Doomed" })} client={c} onChanged={onChanged} onOpen={vi.fn()} />);
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete board…" }));
    expect(action).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Delete “Doomed”?");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(action).not.toHaveBeenCalled();
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete board…" }));
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(action).toHaveBeenCalledWith("p1", "delete");
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("opens the sidebar from the title; menu actions never open the board", async () => {
    const c = client(), onOpen = vi.fn();
    render(<BoardWidget board={makeBoard({ title: "Focus", dashboard: pin("medium", "2026-01-01T00:00:00Z") })} client={c} onChanged={vi.fn()} onOpen={onOpen} />);
    await openMenu();
    await userEvent.keyboard("{Escape}");
    await openMenu();
    await userEvent.click(screen.getByRole("radio", { name: "Large" }));
    expect(onOpen).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Focus" }));
    expect(onOpen).toHaveBeenCalledWith("p1");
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

describe("pinned boards are not chips", () => {
  it("scopedLiveBoards leaves out widget-pinned boards when asked", () => {
    const boards = [makeBoard({ id: "f", title: "Focus", dashboard: pin("medium", "2026-01-01T00:00:00Z") }), makeBoard({ id: "s", title: "Snapshot" })];
    expect(scopedLiveBoards(boards, "global", { excludePinned: true }).map(b => b.id)).toEqual(["s"]);
    expect(scopedLiveBoards(boards, "global").map(b => b.id).sort()).toEqual(["f", "s"]);
  });
});
