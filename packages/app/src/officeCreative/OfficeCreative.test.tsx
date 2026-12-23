import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project, Session, Workspace } from "../desktop/types";
import { officeModel } from "../office/officeModel";
import { OfficeSwitch } from "../officeShared/OfficeSwitch";
import { writeOfficeVersion } from "../officeShared/officeVersion";
import { buildWorkspaceGroups } from "./workspaceGroups";
import { OfficeCreative, type CreativeStyle } from "./CreativeShell";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const NOW = 1_750_000_000_000;

const proj = (id: string, name: string, color: string, extra: Partial<Project> = {}): Project => ({
  id,
  name,
  color,
  path: `/tmp/${id}`,
  policy: "inherit",
  account: null,
  last: null,
  ...extra,
});

const session = (id: string, project: string, title: string, status: Session["status"], pending: Session["pending"] = null): Session => ({
  id,
  project,
  title,
  status,
  updated: NOW - 1000,
  messages: [],
  account: "",
  provider_id: null,
  pending,
  error: null,
});

const PROJECTS: Project[] = [
  proj("boss", "Master Chief", "#d5b16a", { kind: "commander" }),
  proj("p1", "Freddai", "#8b5cf6"),
  proj("p2", "Tally-Studio", "#ec4899"),
  proj("p3", "LiveCasePlus", "#3b82f6"),
  proj("p4", "Sidecar", "#10b981"),
];

const WORKSPACES: Workspace[] = [
  { id: "ws-ai", name: "AI Juicing", color: "#8b5cf6", projects: ["p1", "p2"] },
  { id: "ws-lc", name: "LiveCase", color: "#3b82f6", projects: ["p3"] },
];

const SESSIONS: Session[] = [
  session("t1", "p1", "Build creative virtual offices", "running"),
  session("t2", "p3", "Approve CI deploy", "running", { id: "pend-1", kind: "approval", summary: "Approve CI" } as unknown as Session["pending"]),
  session("t3", "p2", "Polish mobile view", "done"),
];

describe("buildWorkspaceGroups", () => {
  it("groups projects by workspace and puts unassigned projects in Other", () => {
    const visible = PROJECTS.filter(p => p.kind !== "commander");
    const model = officeModel(SESSIONS, PROJECTS, NOW);
    const groups = buildWorkspaceGroups(visible, WORKSPACES, model);
    expect(groups.map(g => g.name)).toEqual(["AI Juicing", "LiveCase", "Other"]);
    expect(groups[0].projects.map(p => p.name)).toEqual(["Freddai", "Tally-Studio"]);
    expect(groups[0].workingCount).toBe(1);
    expect(groups[1].waitingCount).toBe(1);
    expect(groups[2].projects.map(p => p.name)).toEqual(["Sidecar"]);
  });

  it("falls back to a single Workspace group when no workspaces are defined", () => {
    const visible = PROJECTS.filter(p => p.kind !== "commander");
    const model = officeModel(SESSIONS, PROJECTS, NOW);
    const groups = buildWorkspaceGroups(visible, undefined, model);
    expect(groups).toHaveLength(1);
    expect(groups[0].projects).toHaveLength(4);
  });
});

describe("OfficeCreative views", () => {
  it.each<CreativeStyle>(["towers", "transit", "orbits"])("renders %s grouped by workspace and opens threads + project controls", style => {
    const onOpenThread = vi.fn();
    const onOpenCommander = vi.fn();
    render(
      <OfficeCreative
        style={style}
        variant="mini"
        projects={PROJECTS}
        workspaces={WORKSPACES}
        sessions={SESSIONS}
        now={NOW}
        onOpenThread={onOpenThread}
        onOpenCommander={onOpenCommander}
        renderTaskControls={pid => <button type="button">Order for {pid}</button>}
      />,
    );

    expect(screen.getByText("AI Juicing")).toBeTruthy();
    expect(screen.getByText("LiveCase")).toBeTruthy();
    expect(screen.getByText("Freddai")).toBeTruthy();
    expect(screen.getByText("LiveCasePlus")).toBeTruthy();

    // Clicking an active agent opens its thread.
    fireEvent.click(screen.getByRole("button", { name: /Build creative virtual offices/i }));
    expect(onOpenThread).toHaveBeenCalledWith("t1");

    // Clicking Master Chief HUD shortcut opens Commander.
    fireEvent.click(screen.getByRole("button", { name: /Master Chief/i }));
    expect(onOpenCommander).toHaveBeenCalledTimes(1);
  });

  it.each<CreativeStyle>(["towers", "transit", "orbits"])("%s: Workspace options opens its menu without going fullscreen; only Fullscreen expands", style => {
    const onExpand = vi.fn();
    render(<OfficeCreative style={style} variant="mini" projects={PROJECTS} workspaces={WORKSPACES} sessions={SESSIONS} now={NOW} onOpenThread={vi.fn()} onExpand={onExpand} />);

    fireEvent.click(screen.getByRole("button", { name: "Workspace options" }));
    expect(screen.getByRole("menu", { name: "Workspace options" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /Hide idle|Show hidden/ }));
    expect(onExpand).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Office" })).toBeNull();

    fireEvent.click(screen.getByRole("menuitem", { name: "Fullscreen" }));
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog", { name: "Office" })).toBeTruthy();
  });

  it.each<CreativeStyle>(["towers", "transit", "orbits"])("%s: Exit full screen button closes the overlay; Escape works from the body", style => {
    const onClose = vi.fn();
    render(<OfficeCreative style={style} variant="mini" projects={PROJECTS} workspaces={WORKSPACES} sessions={SESSIONS} now={NOW} onOpenThread={vi.fn()} onClose={onClose} />);
    const open = () => { fireEvent.click(screen.getByRole("button", { name: "Workspace options" })); fireEvent.click(screen.getByRole("menuitem", { name: "Fullscreen" })); };
    open();
    const dialog = screen.getByRole("dialog", { name: "Office" });
    const exit = within(dialog).getAllByRole("button", { name: "Exit full screen" });
    expect(exit).toHaveLength(1);
    expect(document.activeElement).toBe(exit[0]);
    fireEvent.click(exit[0]!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    open();
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("OfficeSwitch routes to Towers, Transit, and Orbits and supports fullscreen with version picker", () => {
    writeOfficeVersion("towers");
    render(
      <OfficeSwitch
        variant="full"
        projects={PROJECTS}
        workspaces={WORKSPACES}
        sessions={SESSIONS}
        now={NOW}
        onOpenThread={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Office" });
    expect(dialog.getAttribute("data-style")).toBe("towers");

    const picker = within(dialog).getByLabelText("Office style") as HTMLSelectElement;
    fireEvent.change(picker, { target: { value: "transit" } });
    expect(screen.getByRole("dialog", { name: "Office" }).getAttribute("data-style")).toBe("transit");

    fireEvent.change(within(screen.getByRole("dialog", { name: "Office" })).getByLabelText("Office style"), { target: { value: "orbits" } });
    expect(screen.getByRole("dialog", { name: "Office" }).getAttribute("data-style")).toBe("orbits");
  });
});
