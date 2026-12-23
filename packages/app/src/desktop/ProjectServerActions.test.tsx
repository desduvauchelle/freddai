import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { ProjectServerActions, ProjectServerDot } from "./ProjectServerActions";
import type { ProjectServerStatus } from "./useProjectServers";

afterEach(cleanup);
const config = { command: "pnpm dev", port: 5010 };
function renderMenu(props: { config?: typeof config | null; status?: ProjectServerStatus }) {
  const handlers = { onSetUp: vi.fn(), onStart: vi.fn(), onStop: vi.fn(), onOpen: vi.fn() };
  render(<DropdownMenu open><DropdownMenuTrigger>more</DropdownMenuTrigger><DropdownMenuContent>
    <ProjectServerActions menu="dropdown" config={props.config} status={props.status} {...handlers} />
  </DropdownMenuContent></DropdownMenu>);
  const items = screen.getAllByRole("menuitem").map(el => ({ text: el.textContent, disabled: el.getAttribute("aria-disabled") === "true" }));
  return { items, handlers };
}

describe("ProjectServerActions", () => {
  it("unconfigured: offers set up", async () => {
    const { items, handlers } = renderMenu({ config: null });
    expect(items).toEqual([{ text: "Set up dev server…", disabled: false }]);
    await userEvent.click(screen.getByRole("menuitem", { name: /Set up dev server/ }));
    expect(handlers.onSetUp).toHaveBeenCalled();
  });
  it("stopped: offers start", async () => {
    const { items, handlers } = renderMenu({ config, status: { configured: true, state: "stopped", port: 5010 } });
    expect(items).toEqual([{ text: "Start server", disabled: false }]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Start server" }));
    expect(handlers.onStart).toHaveBeenCalled();
  });
  it("configured without a status yet is treated as stopped", () => {
    expect(renderMenu({ config }).items).toEqual([{ text: "Start server", disabled: false }]);
  });
  it("starting: disabled line only", () => {
    expect(renderMenu({ config, status: { configured: true, state: "starting", port: 5010 } }).items).toEqual([{ text: "Starting server…", disabled: true }]);
  });
  it("running and managed: stop and open", async () => {
    const { items, handlers } = renderMenu({ config, status: { configured: true, state: "running", managed: true, port: 5010, url: "http://localhost:5010/app" } });
    expect(items).toEqual([{ text: "Stop server", disabled: false }, { text: "Open localhost:5010", disabled: false }]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Open localhost:5010" }));
    expect(handlers.onOpen).toHaveBeenCalledWith("http://localhost:5010/app");
  });
  it("running but not managed: no stop, still open", () => {
    expect(renderMenu({ config, status: { configured: true, state: "running", managed: false, port: 5010, url: "http://localhost:5010/" } }).items)
      .toEqual([{ text: "Server running (started outside Freddai)", disabled: true }, { text: "Open localhost:5010", disabled: false }]);
  });
  it("failed: shows the short reason and offers start", () => {
    expect(renderMenu({ config, status: { configured: true, state: "failed", port: 5010, detail: "EADDRINUSE: port in use\nstack…" } }).items)
      .toEqual([{ text: "Failed: EADDRINUSE: port in use", disabled: true }, { text: "Start server", disabled: false }]);
  });
});

describe("ProjectServerDot", () => {
  it("is hidden when stopped or unconfigured", () => {
    const { container } = render(<><ProjectServerDot status={{ configured: true, state: "stopped" }} /><ProjectServerDot status={undefined} /></>);
    expect(container.innerHTML).toBe("");
  });
  it("labels running, starting and failed with state colours", () => {
    render(<>
      <ProjectServerDot status={{ configured: true, state: "running", managed: true, port: 5010 }} />
      <ProjectServerDot status={{ configured: true, state: "starting", port: 5011 }} />
      <ProjectServerDot status={{ configured: true, state: "failed", detail: "command not found: pnpm" }} />
    </>);
    expect(screen.getByRole("img", { name: "Dev server running on localhost:5010" }).className).toContain("project-server-running");
    expect(screen.getByRole("img", { name: "Dev server starting on localhost:5011" }).className).toContain("project-server-starting");
    expect(screen.getByRole("img", { name: "Dev server failed: command not found: pnpm" }).className).toContain("state-Failed");
  });
});
