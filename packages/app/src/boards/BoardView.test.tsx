import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
import { BoardView } from "./BoardView";
import { ThreadLinksContext } from "../conversation/ThreadLinksContext";
import type { BoardsClient } from "./boards-api";
import { NOW, makeBoard } from "./boards-test-utils";

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
HTMLElement.prototype.scrollIntoView = vi.fn();
HTMLElement.prototype.hasPointerCapture = () => false;
HTMLElement.prototype.releasePointerCapture = vi.fn();
HTMLElement.prototype.setPointerCapture = vi.fn();
afterEach(() => { cleanup(); vi.useRealTimers(); });

function client(over: Partial<BoardsClient> = {}) {
  return {
    list: vi.fn(), get: vi.fn(async (_id: string, version?: number) => ({ board: makeBoard(), html: `<p>content v${version ?? "current"}</p>` })),
    refresh: vi.fn(async () => ({ board: makeBoard() })), action: vi.fn(async () => ({ board: makeBoard() })), ...over,
  } as BoardsClient & { get: ReturnType<typeof vi.fn>; refresh: ReturnType<typeof vi.fn>; action: ReturnType<typeof vi.fn> };
}
const frame = (title = "Pipeline") => (screen.getByTitle(title) as HTMLIFrameElement).srcdoc;
const props = { onBack: vi.fn(), onChanged: vi.fn() };

describe("BoardView", () => {
  it("refetches the html when the polled version changes", async () => {
    const c = client();
    c.get.mockResolvedValueOnce({ board: makeBoard(), html: "<p>first</p>" }).mockResolvedValueOnce({ board: makeBoard({ version: 3 }), html: "<p>second</p>" });
    const { rerender } = render(<BoardView board={makeBoard({ version: 2 })} client={c} {...props} />);
    await waitFor(() => expect(frame()).toContain("first"));
    rerender(<BoardView board={makeBoard({ version: 2, checkedAt: NOW })} client={c} {...props} />);
    expect(c.get).toHaveBeenCalledTimes(1);
    rerender(<BoardView board={makeBoard({ version: 3 })} client={c} {...props} />);
    await waitFor(() => expect(frame()).toContain("second"));
    expect(c.get).toHaveBeenCalledTimes(2);
    expect(c.get).toHaveBeenLastCalledWith("p1", undefined, { viewed: false });
  });

  describe("recording views", () => {
    const looking = (visible: boolean, focused: boolean) => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue(visible ? "visible" : "hidden");
      vi.spyOn(document, "hasFocus").mockReturnValue(focused);
    };
    afterEach(() => { vi.restoreAllMocks(); });

    it("passes viewed false while the window is unfocused or hidden, true while focused and visible", async () => {
      looking(true, false);
      const a = client();
      render(<BoardView board={makeBoard()} client={a} {...props} />);
      await waitFor(() => expect(a.get).toHaveBeenCalledWith("p1", undefined, { viewed: false }));
      cleanup();
      looking(false, true);
      const b = client();
      render(<BoardView board={makeBoard()} client={b} {...props} />);
      await waitFor(() => expect(b.get).toHaveBeenCalledWith("p1", undefined, { viewed: false }));
      cleanup();
      looking(true, true);
      const c = client();
      render(<BoardView board={makeBoard()} client={c} {...props} />);
      await waitFor(() => expect(c.get).toHaveBeenCalledWith("p1", undefined, { viewed: true }));
    });

    it("an old version preview never counts as a view", async () => {
      looking(true, true);
      const c = client();
      render(<BoardView board={makeBoard()} client={c} {...props} />);
      await waitFor(() => expect(c.get).toHaveBeenCalledTimes(1));
      await userEvent.click(screen.getByRole("button", { name: "More actions" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: /Versions/ }));
      await userEvent.click(await screen.findByRole("button", { name: "View" }));
      await waitFor(() => expect(c.get).toHaveBeenLastCalledWith("p1", 1, { viewed: false }));
    });

    it("re-checks on focus at most once per 10 minutes while mounted", async () => {
      looking(true, false);
      const c = client();
      render(<BoardView board={makeBoard()} client={c} {...props} />);
      await waitFor(() => expect(c.get).toHaveBeenCalledTimes(1));
      looking(true, true);
      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(c.get).toHaveBeenLastCalledWith("p1", { viewed: true }));
      expect(c.get).toHaveBeenCalledTimes(2);
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      expect(c.get).toHaveBeenCalledTimes(2);
    });
  });

  it("shows a non-dismissible failure banner above stale content and the out-of-date status", async () => {
    const board = makeBoard({ status: "failed", statusDetail: { reason: "The CRM was unreachable", at: Date.now() - 120_000, thread: "t9" } });
    const links = { openThread: vi.fn(), threadInfo: () => undefined };
    const c = client();
    render(<ThreadLinksContext.Provider value={links}><BoardView board={board} client={c} {...props} /></ThreadLinksContext.Provider>);
    const banner = screen.getByTestId("board-failure-banner");
    expect(banner.textContent).toMatch(/Refresh failed .+: The CRM was unreachable\. Showing content from /);
    expect(banner.querySelector("[aria-label*=ismiss]")).toBeNull();
    expect(document.querySelector(".board-compact-status")?.textContent).toBe("Refresh failed");
    expect(document.querySelector(".board-compact-status")?.getAttribute("data-tone")).toBe("failed");
    expect(screen.queryByText(/^Updated /)).toBeNull();
    await waitFor(() => expect(frame()).toContain("content"));
    // banner precedes the content in the document
    expect(banner.compareDocumentPosition(screen.getByTitle("Pipeline")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Open refresh thread" }));
    expect(links.openThread).toHaveBeenCalledWith("t9");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(c.refresh).toHaveBeenCalledWith("p1");
  });

  it("disables Refresh and keeps the old content while refreshing", async () => {
    render(<BoardView board={makeBoard({ status: "refreshing", statusDetail: { since: Date.now() } })} client={client()} {...props} />);
    expect((screen.getByRole("button", { name: /Refresh/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText(/Refreshing…/).length).toBeGreaterThan(0);
    await waitFor(() => expect(frame()).toContain("content"));
  });

  it("hides Refresh when the board is not refreshable and shows the server's message when refreshing fails", async () => {
    const { unmount } = render(<BoardView board={makeBoard({ refreshable: false })} client={client()} {...props} />);
    expect(screen.queryByRole("button", { name: /^Refresh$/ })).toBeNull();
    unmount();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = client({ refresh: vi.fn(async () => { throw "A refresh is already running"; }) });
    render(<BoardView board={makeBoard()} client={c} {...props} />);
    await userEvent.click(screen.getByRole("button", { name: /Refresh/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("A refresh is already running");
    warn.mockRestore();
  });

  describe("Refresh in the more menu", () => {
    const openMenu = async () => { await userEvent.click(screen.getByRole("button", { name: "More actions" })); };

    it("compact + refreshable: offers Refresh and selecting it refreshes the board", async () => {
      const c = client();
      render(<BoardView board={makeBoard()} client={c} {...props} />);
      await openMenu();
      await userEvent.click(await screen.findByRole("menuitem", { name: "Refresh" }));
      await waitFor(() => expect(c.refresh).toHaveBeenCalledWith("p1"));
    });

    it("compact + not refreshable: no Refresh item", async () => {
      render(<BoardView board={makeBoard({ refreshable: false })} client={client()} {...props} />);
      await openMenu();
      await screen.findByRole("menuitem", { name: /Versions/ });
      expect(screen.queryByRole("menuitem", { name: /Refresh/ })).toBeNull();
    });

    it("compact + refreshing: reads Refreshing… and is disabled", async () => {
      render(<BoardView board={makeBoard({ status: "refreshing", statusDetail: { since: Date.now() } })} client={client()} {...props} />);
      await openMenu();
      const item = await screen.findByRole("menuitem", { name: "Refreshing…" });
      expect(item.getAttribute("aria-disabled")).toBe("true");
    });

    it("desktop: no Refresh item in the menu (the labelled header button only)", async () => {
      render(<BoardView board={makeBoard()} client={client()} desktop {...props} />);
      expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
      await openMenu();
      await screen.findByRole("menuitem", { name: /Versions/ });
      expect(screen.queryByRole("menuitem", { name: "Refresh" })).toBeNull();
    });
  });

  it("previews an older version with a restore bar", async () => {
    const c = client();
    render(<BoardView board={makeBoard()} client={c} {...props} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Versions/ }));
    await userEvent.click(await screen.findByRole("button", { name: "View" }));
    expect(await screen.findByText(/Viewing version 1 from/)).toBeTruthy();
    await waitFor(() => expect(c.get).toHaveBeenLastCalledWith("p1", 1, { viewed: false }));
    await userEvent.click(screen.getByRole("button", { name: "Restore this version" }));
    await waitFor(() => expect(c.action).toHaveBeenCalledWith("p1", "rollback", 1));
    await waitFor(() => expect(screen.queryByText(/Viewing version/)).toBeNull());
  });

  it("confirms before deleting", async () => {
    const c = client(), onBack = vi.fn();
    render(<BoardView board={makeBoard()} client={c} onBack={onBack} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Delete/ }));
    expect(c.action).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(c.action).toHaveBeenCalledWith("p1", "delete"));
    await waitFor(() => expect(onBack).toHaveBeenCalled());
  });
  describe("refresh without asking", () => {
    const unattendedBoard = () => makeBoard({ refresh: { ...makeBoard().refresh!, unattended: true } });
    const openMenu = async () => { await userEvent.click(screen.getByRole("button", { name: "More actions" })); };

    it("turning it on asks first, naming the project; turning it off is immediate", async () => {
      const c = client();
      const { unmount } = render(<BoardView board={makeBoard()} client={c} projectName={id => id === "proj" ? "Acme" : undefined} {...props} />);
      await openMenu();
      const item = await screen.findByRole("menuitemcheckbox", { name: "Refresh without asking" });
      expect(item.getAttribute("aria-checked")).toBe("false");
      await userEvent.click(item);
      expect(await screen.findByText("Let this board refresh without asking?")).toBeTruthy();
      expect(screen.getByText(/Refresh runs for “Pipeline” will run in Acme without stopping for approval\. You can turn this off here at any time\./)).toBeTruthy();
      expect(screen.queryByText(/still needs your approval/)).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(c.action).not.toHaveBeenCalled();
      await openMenu();
      await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Refresh without asking" }));
      await userEvent.click(await screen.findByRole("button", { name: "Allow" }));
      await waitFor(() => expect(c.action).toHaveBeenCalledWith("p1", "allow_unattended"));
      unmount();
      const off = client();
      render(<BoardView board={unattendedBoard()} client={off} {...props} />);
      await openMenu();
      const checked = await screen.findByRole("menuitemcheckbox", { name: "Refresh without asking" });
      expect(checked.getAttribute("aria-checked")).toBe("true");
      await userEvent.click(checked);
      await waitFor(() => expect(off.action).toHaveBeenCalledWith("p1", "require_approval"));
      expect(screen.queryByText("Let this board refresh without asking?")).toBeNull();
    });

    it("falls back to 'its project' and is hidden for a board that cannot refresh", async () => {
      const { unmount } = render(<BoardView board={makeBoard()} client={client()} {...props} />);
      await openMenu();
      await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Refresh without asking" }));
      expect(await screen.findByText(/will run in its project without stopping/)).toBeTruthy();
      unmount();
      render(<BoardView board={makeBoard({ refreshable: false, refresh: null })} client={client()} {...props} />);
      await openMenu();
      await screen.findByRole("menuitem", { name: /Versions/ });
      expect(screen.queryByRole("menuitemcheckbox", { name: "Refresh without asking" })).toBeNull();
    });

    it("shows a notice while a refresh waits for approval and can always allow it from there", async () => {
      const links = { openThread: vi.fn(), threadInfo: () => undefined };
      const c = client();
      const waiting = makeBoard({ status: "refreshing", statusDetail: { since: Date.now(), thread: "t5", needsApproval: true, reason: "The refresh run is waiting for an approval or an answer." } });
      render(<ThreadLinksContext.Provider value={links}><BoardView board={waiting} client={c} {...props} /></ThreadLinksContext.Provider>);
      const notice = screen.getByTestId("board-approval-notice");
      expect(notice.textContent).toContain("This refresh is waiting for your approval.");
      expect(screen.queryByTestId("board-failure-banner")).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Open refresh thread" }));
      expect(links.openThread).toHaveBeenCalledWith("t5");
      await userEvent.click(screen.getByRole("button", { name: "Always allow for this board" }));
      expect(await screen.findByText(/The run that is waiting now still needs your approval in its thread\./)).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "Allow" }));
      await waitFor(() => expect(c.action).toHaveBeenCalledWith("p1", "allow_unattended"));
    });

    it("shows why refresh runs will ask for approval when the host reports unattendedBlocked", () => {
      const base = makeBoard();
      const blocked = makeBoard({ refresh: { ...base.refresh!, unattendedBlocked: "The agent cannot run with Full Access." } });
      render(<BoardView board={blocked} client={client()} {...props} />);
      expect(screen.getByTestId("board-unattended-blocked").textContent).toContain("Refresh runs will ask for approval: The agent cannot run with Full Access");
    });

    it("shows no blocked notice without unattendedBlocked", () => {
      render(<BoardView board={makeBoard()} client={client()} {...props} />);
      expect(screen.queryByTestId("board-unattended-blocked")).toBeNull();
    });

    it("shows no notice without needsApproval", () => {
      render(<BoardView board={makeBoard({ status: "refreshing", statusDetail: { since: Date.now() } })} client={client()} {...props} />);
      expect(screen.queryByTestId("board-approval-notice")).toBeNull();
    });

    it("shows the host's error inline when the grant fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const c = client({ action: vi.fn(async () => { throw "Full Access is unavailable for Test: Bypass permissions is not supported by this provider."; }) });
      render(<BoardView board={makeBoard()} client={c} {...props} />);
      await openMenu();
      await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Refresh without asking" }));
      await userEvent.click(await screen.findByRole("button", { name: "Allow" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Full Access is unavailable for Test");
      warn.mockRestore();
    });
  });

  describe("single-row header (phone, sheet, iPad)", () => {
    it("is one row: Close, title, compact freshness, Refresh, more; no scope chip or long status line", () => {
      render(<BoardView board={makeBoard({ updatedAt: Date.now() - 41 * 60_000, nextRefreshAt: Date.now() + 3_600_000 })} client={client()} sheet {...props} />);
      const header = document.querySelector(".board-view-header") as HTMLElement;
      expect(header.getAttribute("data-compact")).toBe("true");
      expect([...header.children].map(c => c.getAttribute("aria-label") ?? c.className.split(" ")[0])).toEqual(
        ["Back", "board-compact-title", "board-compact-status", "board-header-spacer", "Refresh", "Threads", "More actions"]);
      expect(header.querySelector("h1")?.textContent).toBe("Pipeline");
      expect(header.querySelector(".board-compact-status")?.textContent).toBe("41m ago");
      expect(header.querySelector(".board-chip")).toBeNull();
      expect(header.textContent).not.toMatch(/Global|next|Updated/);
    });

    it("shows red failed text in place of freshness, and Refreshing… while refreshing", () => {
      const { unmount } = render(<BoardView board={makeBoard({ status: "failed", statusDetail: { reason: "x", at: Date.now() } })} client={client()} {...props} />);
      const failed = document.querySelector(".board-compact-status") as HTMLElement;
      expect(failed.textContent).toBe("Refresh failed");
      expect(failed.getAttribute("data-tone")).toBe("failed");
      unmount();
      render(<BoardView board={makeBoard({ status: "refreshing", statusDetail: { since: Date.now() } })} client={client()} {...props} />);
      expect(document.querySelector(".board-compact-status")?.textContent).toBe("Refreshing…");
      expect(document.querySelector(".board-refresh svg")?.getAttribute("class")).toContain("board-spin");
    });

    it("moves the scope and the full freshness line into the more menu", async () => {
      render(<BoardView board={makeBoard({ updatedAt: NOW - 3 * 3_600_000, checkedAt: NOW - 5 * 60_000, nextRefreshAt: NOW + 3_600_000 })} client={client()} {...props} />);
      await userEvent.click(screen.getByRole("button", { name: "More actions" }));
      const info = await screen.findByTestId("board-menu-info");
      expect(info.textContent).toContain("Global");
      expect(info.textContent).toMatch(/Updated .+ · checked .+ · next /);
    });

    it("keeps the two-line title block on the desktop pane", () => {
      render(<BoardView board={makeBoard()} client={client()} desktop {...props} />);
      expect(document.querySelector(".board-view-header")?.getAttribute("data-compact")).toBeNull();
      expect(document.querySelector(".board-chip")?.textContent).toBe("Global");
    });
  });

  describe("Threads button", () => {
    const threads = [
      { id: "t2", title: "Refresh board: Pipeline", status: "waiting", updated: Date.now() - 60_000, needsYou: true },
      { id: "t1", title: "Refresh page: Pipeline (earlier)", status: "done", updated: Date.now() - 3 * 3_600_000, needsYou: false },
    ];
    it("lists the refresh runs with a count badge and opens one through the thread links", async () => {
      const links = { openThread: vi.fn(), threadInfo: () => undefined };
      render(<ThreadLinksContext.Provider value={links}><BoardView board={makeBoard({ threads })} client={client()} {...props} /></ThreadLinksContext.Provider>);
      const button = screen.getByRole("button", { name: "Threads (2)" });
      expect(button.textContent).toBe("2");
      expect(button.getAttribute("data-attention")).toBe("true");
      await userEvent.click(button);
      const rows = screen.getAllByRole("button").filter(b => b.classList.contains("board-thread-row"));
      expect(rows.map(r => r.textContent)).toEqual([expect.stringContaining("Needs you"), expect.stringContaining("Done")]);
      // t1 keeps its pre-rename "Refresh page: " title and is listed like the new "Refresh board: " one.
      expect(rows[1].textContent).toContain("Refresh page: Pipeline (earlier)");
      await userEvent.click(rows[1]);
      expect(links.openThread).toHaveBeenCalledWith("t1");
      expect(screen.queryByRole("list", { name: "Refresh threads" })).toBeNull();
    });
    it("shows an empty state when the board has not run yet, and no button on a board without a refresh", async () => {
      const { rerender } = render(<BoardView board={makeBoard({ threads: [] })} client={client()} {...props} />);
      await userEvent.click(screen.getByRole("button", { name: "Threads" }));
      expect(screen.getByText("No refresh runs yet")).toBeTruthy();
      rerender(<BoardView board={makeBoard({ refreshable: false, refresh: null })} client={client()} {...props} />);
      expect(screen.queryByRole("button", { name: /^Threads/ })).toBeNull();
    });
  });

  it("offers Open in new window only when the host can open one, calls it with the board id, and shows a rejection inline", async () => {
    const c = client();
    const { rerender } = render(<BoardView board={makeBoard()} client={c} {...props} />);
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();
    const open = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce("Board no longer exists");
    rerender(<BoardView board={makeBoard()} client={c} onOpenInWindow={open} {...props} />);
    await userEvent.click(screen.getByRole("button", { name: "Open in new window" }));
    expect(open).toHaveBeenCalledWith("p1");
    expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Open in new window" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not open the board in a new window: Board no longer exists");
  });

  it("standalone: no leave button or Open in new window, Escape from the board does not leave", async () => {
    const onBack = vi.fn();
    render(<BoardView board={makeBoard()} client={client()} desktop standalone onOpenInWindow={vi.fn()} onBack={onBack} onChanged={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open in new window" })).toBeNull();
    expect(document.querySelector(".board-view-header")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    await waitFor(() => expect(frame()).toContain("content"));
  });
});
