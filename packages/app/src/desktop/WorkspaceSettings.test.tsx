// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSettings } from "./WorkspaceSettings";
import type { Project } from "./types";
afterEach(cleanup);
const project: Project = { id: "p", name: "Alpha", path: "/alpha", color: "#ffffff", policy: "inherit", account: null, last: null };
const workspace = { id: "w", name: "Personal", color: "#b59ae9", projects: [] as string[] };
it("creates a trimmed workspace with a chosen color", async () => {
  const save = vi.fn().mockResolvedValue(true);
  render(<WorkspaceSettings projects={[project]} workspaces={[]} disabled={false} onSave={save}/>);
  expect(screen.queryByLabelText("New workspace name")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "New workspace" }));
  fireEvent.change(screen.getByLabelText("New workspace name"), { target: { value: " Work " } });
  fireEvent.click(screen.getByRole("button", { name: "Choose new workspace color" }));
  fireEvent.change(screen.getByLabelText("New workspace color"), { target: { value: "#112233" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply color" }));
  fireEvent.click(screen.getByText("Create workspace"));
  expect(save).toHaveBeenCalledWith([expect.objectContaining({ name: "Work", color: "#112233", projects: [] })]);
  await waitFor(() => expect(screen.queryByLabelText("New workspace name")).toBeNull());
});
it("adds projects through the plus button and by drag and drop without duplicates", async () => {
  const save = vi.fn().mockResolvedValue(true);
  const view = render(<WorkspaceSettings projects={[project]} workspaces={[workspace]} disabled={false} onSave={save}/>);
  fireEvent.click(screen.getByText("Add projects"));
  fireEvent.click(screen.getByRole("button", { name: "Alpha" }));
  expect(save).toHaveBeenLastCalledWith([{ ...workspace, projects: ["p"] }]);
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  fireEvent.drop(screen.getByRole("region", { name: "Personal workspace" }), { dataTransfer: { getData: () => "p" } });
  expect(save).toHaveBeenCalledTimes(2);
  view.rerender(<WorkspaceSettings projects={[project]} workspaces={[{ ...workspace, projects: ["p"] }]} disabled={false} onSave={save}/>);
  fireEvent.drop(screen.getByRole("region", { name: "Personal workspace" }), { dataTransfer: { getData: () => "p" } });
  expect(save).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByLabelText("Remove Alpha from Personal"));
  fireEvent.click(screen.getByRole("button", { name: "Remove from workspace" }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith([workspace]));
});
it("edits names and colors and confirms deletion of only the workspace", async () => {
  const save = vi.fn().mockResolvedValue(true);
  render(<WorkspaceSettings projects={[project]} workspaces={[workspace]} disabled={false} onSave={save}/>);
  const name = screen.getByLabelText("Name for Personal");
  fireEvent.change(name, { target: { value: "Renamed" } }); fireEvent.blur(name);
  expect(save).toHaveBeenLastCalledWith([{ ...workspace, name: "Renamed" }]);
  expect(screen.queryByLabelText("Color for Personal")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Choose color for personal" }));
  fireEvent.change(screen.getByLabelText("Color for Personal"), { target: { value: "#123456" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply color" }));
  expect(save).toHaveBeenLastCalledWith([{ ...workspace, color: "#123456" }]);
  fireEvent.click(screen.getByRole("button", { name: "Delete workspace Personal" }));
  expect(screen.getByText(/Its projects move to No workspace/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Delete workspace" }));
  await waitFor(() => expect(save).toHaveBeenLastCalledWith([]));
});
it("assigns an unassigned project on pointer release over a workspace and ignores canceled/outside drags", () => {
  vi.stubGlobal('PointerEvent', MouseEvent);
  const save = vi.fn().mockResolvedValue(true);
  render(<WorkspaceSettings projects={[project]} workspaces={[workspace]} disabled={false} onSave={save}/>);
  const source = within(screen.getByRole('region', { name: 'No workspace' })).getByRole('button', { name: 'Move Alpha' });
  source.setPointerCapture = vi.fn();
  const target = screen.getByRole('region', { name: 'Personal workspace' });
  const hit = vi.fn((): Element | null => target);
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
  fireEvent.pointerDown(source, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(source, { clientX: 100, clientY: 200 });
  expect(target.classList.contains('workspace-drop-target')).toBe(true);
  fireEvent.pointerUp(source, { clientX: 100, clientY: 200 });
  expect(save).toHaveBeenCalledExactlyOnceWith([{ ...workspace, projects: ['p'] }]);
  expect(target.classList.contains('workspace-drop-target')).toBe(false);
  fireEvent.pointerDown(source, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(source, { clientX: 100, clientY: 200 });
  fireEvent.pointerCancel(source);
  fireEvent.pointerUp(source, { clientX: 100, clientY: 200 });
  expect(save).toHaveBeenCalledTimes(1);
  hit.mockReturnValue(null);
  fireEvent.pointerDown(source, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(source, { clientX: 100, clientY: 200 });
  fireEvent.pointerUp(source, { clientX: 100, clientY: 200 });
  expect(save).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'elementFromPoint');
});
it("moves workspaces with the keyboard, preserving membership and respecting boundaries and disabled editing", () => {
  const save = vi.fn().mockResolvedValue(true);
  const second = { ...workspace, id: "w2", name: "Work", projects: ["p"] };
  const view = render(<WorkspaceSettings projects={[project]} workspaces={[workspace, second]} disabled={false} onSave={save}/>);
  const handle = screen.getByRole("button", { name: "Reorder workspace Personal" });
  fireEvent.keyDown(handle, { key: "ArrowUp", altKey: true });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  expect(save).not.toHaveBeenCalled();
  fireEvent.keyDown(handle, { key: "ArrowDown", altKey: true });
  expect(save).toHaveBeenCalledExactlyOnceWith([second, workspace]);
  view.rerender(<WorkspaceSettings projects={[project]} workspaces={[second, workspace]} disabled={false} onSave={save}/>);
  fireEvent.keyDown(handle, { key: "ArrowUp", altKey: true });
  expect(save).toHaveBeenLastCalledWith([workspace, second]);
  view.rerender(<WorkspaceSettings projects={[project]} workspaces={[second, workspace]} disabled={true} onSave={save}/>);
  fireEvent.keyDown(handle, { key: "ArrowUp", altKey: true });
  expect(save).toHaveBeenCalledTimes(2);
});
it("inserts a dragged workspace before or after a card and ignores canceled and outside drops", () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const save = vi.fn().mockResolvedValue(true);
  const second = { ...workspace, id: "w2", name: "Work", projects: ["p"] };
  render(<WorkspaceSettings projects={[project]} workspaces={[workspace, second]} disabled={false} onSave={save}/>);
  const handle = screen.getByRole("button", { name: "Reorder workspace Personal" });
  handle.setPointerCapture = vi.fn();
  const target = screen.getByRole("region", { name: "Work workspace" });
  vi.spyOn(target, "getBoundingClientRect").mockReturnValue({ top: 100, height: 100 } as DOMRect);
  const hit = vi.fn((): Element | null => target);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  try {
    fireEvent.pointerDown(handle, { button: 0 });
    fireEvent.pointerMove(handle, { clientX: 10, clientY: 190 });
    expect(target.classList.contains("project-reorder-after")).toBe(true);
    fireEvent.pointerUp(handle, { clientX: 10, clientY: 190 });
    expect(save).toHaveBeenCalledExactlyOnceWith([second, workspace]);
    fireEvent.pointerDown(handle, { button: 0 });
    fireEvent.pointerUp(handle, { clientX: 10, clientY: 110 });
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(handle, { button: 0 });
    fireEvent.pointerCancel(handle);
    fireEvent.pointerUp(handle, { clientX: 10, clientY: 190 });
    expect(save).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(handle, { button: 0 });
    hit.mockReturnValue(null);
    fireEvent.pointerUp(handle, { clientX: 10, clientY: 190 });
    expect(save).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "elementFromPoint");
  }
});

it("moves a member by touch between workspaces, preserves unrelated memberships, and unassigns projects", () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const save = vi.fn().mockResolvedValue(true);
  const first = { ...workspace, projects: ["p"] };
  const second = { ...workspace, id: "w2", name: "Work", projects: [] };
  const third = { ...workspace, id: "w3", name: "Shared", projects: ["p"] };
  const view = render(<WorkspaceSettings projects={[project]} workspaces={[first, second, third]} disabled={false} onSave={save}/>);
  fireEvent.click(screen.getByRole("button", { name: /^Personal/ }));
  const handle = screen.getByRole("button", { name: "Move Alpha from Personal" });
  handle.setPointerCapture = vi.fn();
  const hit = vi.fn((): Element | null => screen.getByRole("region", { name: "Work workspace" }));
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  try {
    fireEvent.pointerDown(handle, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(handle, { clientX: 100, clientY: 200 });
    fireEvent.pointerUp(handle, { clientX: 100, clientY: 200 });
    expect(save).toHaveBeenLastCalledWith([workspace, { ...second, projects: ["p"] }, third]);
    hit.mockImplementation(() => screen.getByRole("region", { name: "No workspace" }));
    fireEvent.pointerDown(handle, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(handle, { clientX: 100, clientY: 200 });
    fireEvent.pointerUp(handle, { clientX: 100, clientY: 200 });
    expect(save).toHaveBeenLastCalledWith([workspace, second, third]);
    expect(screen.queryByRole("combobox")).toBeNull();
    view.rerender(<WorkspaceSettings projects={[project]} workspaces={[first, second, third]} disabled={true} onSave={save}/>);
    fireEvent.pointerDown(handle, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(handle, { clientX: 100, clientY: 200 });
    fireEvent.pointerUp(handle, { clientX: 100, clientY: 200 });
    expect(save).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); Reflect.deleteProperty(document, "elementFromPoint"); }
});

it("keeps the picker open after adding, searches, and returns to the workspace with Done", async () => {
  const save = vi.fn().mockResolvedValue(true);
  const other = { ...project, id: 'b', name: 'Beta' };
  const view = render(<WorkspaceSettings projects={[project, other]} workspaces={[workspace]} disabled={false} onSave={save}/>);
  fireEvent.click(screen.getByText('Add projects'));
  const sheet = screen.getByRole('dialog', { name: 'Add projects to Personal' });
  fireEvent.change(within(sheet).getByLabelText('Search projects'), { target: { value: 'alp' } });
  expect(within(sheet).queryByRole('button', { name: 'Beta' })).toBeNull();
  fireEvent.click(within(sheet).getByRole('button', { name: 'Alpha' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  view.rerender(<WorkspaceSettings projects={[project, other]} workspaces={[{ ...workspace, projects: ['p'] }]} disabled={false} onSave={save}/>);
  expect(within(sheet).getByRole('button', { name: 'Alpha, added' }).hasAttribute('disabled')).toBe(true);
  fireEvent.change(within(sheet).getByLabelText('Search projects'), { target: { value: 'zzz' } });
  expect(within(sheet).getByText('No projects match “zzz”.')).toBeTruthy();
  fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it("shows failed saves inside the sheet and permits retry without losing the selection flow", async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValue(true);
  render(<WorkspaceSettings projects={[project]} workspaces={[workspace]} disabled={false} onSave={save}/>);
  fireEvent.click(screen.getByText('Add projects'));
  fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Connection lost'));
  fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('dialog')).toBeTruthy();
});
it("never lists the commander project in projects, no-workspace group or the add picker", () => {
  const commander = { ...project, id: "c", name: "CommanderHQ", kind: "commander" as const };
  render(<WorkspaceSettings projects={[project, commander]} workspaces={[workspace]} disabled={false} onSave={vi.fn()}/>);
  expect(within(screen.getByRole("region", { name: "No workspace" })).getByText("Alpha")).toBeTruthy();
  expect(screen.queryByText("CommanderHQ")).toBeNull();
  fireEvent.click(screen.getByText("Add projects"));
  expect(screen.getByRole("button", { name: "Alpha" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "CommanderHQ" })).toBeNull();
});
it("collapses and expands workspace sections with a project count badge", () => {
  const save = vi.fn().mockResolvedValue(true);
  const many = ["a", "b", "c"].map(id => ({ ...workspace, id, name: `WS ${id}`, projects: id === "a" ? ["p"] : [] }));
  render(<WorkspaceSettings projects={[project]} workspaces={many} disabled={false} onSave={save}/>);
  const toggle = screen.getByRole("button", { name: /^WS a/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(within(toggle).getByText("1 project")).toBeTruthy();
  expect(screen.queryByLabelText("Name for WS a")).toBeNull();
  expect(screen.getByRole("button", { name: "Delete workspace WS a" })).toBeTruthy();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByLabelText("Name for WS a")).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.queryByLabelText("Name for WS a")).toBeNull();
  fireEvent.drop(screen.getByRole("region", { name: "WS b workspace" }), { dataTransfer: { getData: () => "p" } });
  expect(save).toHaveBeenCalledTimes(1);
});

const second = { ...workspace, id: "w2", name: "Work", color: "#112233", projects: [] as string[] };
const beta: Project = { ...project, id: "b", name: "Beta" };
const gamma: Project = { ...project, id: "g", name: "Gamma" };
it("has no Your projects group and lists ungrouped projects in No workspace with an explanation", () => {
  render(<WorkspaceSettings projects={[project, beta, gamma]} workspaces={[{ ...workspace, projects: ["g"] }]} disabled={false} onSave={vi.fn()}/>);
  expect(screen.queryByText("Your projects")).toBeNull();
  expect(screen.queryByRole("region", { name: "Available projects" })).toBeNull();
  const none = screen.getByRole("region", { name: "No workspace" });
  expect(within(none).getByText("Projects that are not in a workspace.")).toBeTruthy();
  expect(within(none).getByText("Alpha")).toBeTruthy();
  expect(within(none).getByText("Beta")).toBeTruthy();
  expect(within(none).queryByText("Gamma")).toBeNull();
  expect(within(none).getByText("2 projects")).toBeTruthy();
  // The old always-visible create form is gone; "No workspace" comes after the workspaces.
  expect(screen.queryByLabelText("New workspace name")).toBeNull();
  const card = screen.getByRole("region", { name: "Personal workspace" });
  expect(card.compareDocumentPosition(none) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
it("renders projects as rows with settings and remove buttons, and follows the global order for No workspace", () => {
  const openSettings = vi.fn();
  render(<WorkspaceSettings projects={[project, beta]} workspaces={[]} disabled={false} onSave={vi.fn()} projectOrder={["b", "p"]} onOpenProjectSettings={openSettings} onAddProject={vi.fn()}/>);
  const none = screen.getByRole("region", { name: "No workspace" });
  const names = within(none).getAllByRole("listitem").map(item => item.textContent);
  expect(names).toEqual(["Beta", "Alpha"]);
  fireEvent.click(within(none).getByRole("button", { name: "Settings for Alpha" }));
  expect(openSettings).toHaveBeenCalledWith("p");
  expect(within(none).queryByRole("button", { name: /^Remove/ })).toBeNull();
});
it("asks before removing a project from a workspace and does nothing on cancel", async () => {
  const save = vi.fn().mockResolvedValue(true);
  render(<WorkspaceSettings projects={[project]} workspaces={[{ ...workspace, projects: ["p"] }]} disabled={false} onSave={save}/>);
  fireEvent.click(screen.getByRole("button", { name: "Remove Alpha from Personal" }));
  const dialog = screen.getByRole("dialog", { name: "Remove Alpha from Personal?" });
  expect(within(dialog).getByText(/folder on disk is not touched/)).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" })));
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Remove Alpha from Personal" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove from workspace" }));
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith([{ ...workspace, projects: [] }]));
});
it("keeps the confirm open and shows the error when removing fails", async () => {
  const save = vi.fn().mockRejectedValue(new Error("Host unreachable"));
  render(<WorkspaceSettings projects={[project]} workspaces={[{ ...workspace, projects: ["p"] }]} disabled={false} onSave={save}/>);
  fireEvent.click(screen.getByRole("button", { name: "Remove Alpha from Personal" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove from workspace" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Host unreachable"));
  expect(screen.getByRole("dialog")).toBeTruthy();
});
it("asks before deleting a workspace and does nothing on cancel", async () => {
  const save = vi.fn().mockResolvedValue(true);
  render(<WorkspaceSettings projects={[project]} workspaces={[workspace]} disabled={false} onSave={save}/>);
  fireEvent.click(screen.getByRole("button", { name: "Delete workspace Personal" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(save).not.toHaveBeenCalled();
});
it("hands the settings icon and add-project buttons to the caller", () => {
  const openSettings = vi.fn(), add = vi.fn();
  render(<WorkspaceSettings projects={[project]} workspaces={[{ ...workspace, projects: ["p"] }]} disabled={false} onSave={vi.fn()} onOpenProjectSettings={openSettings} onAddProject={add}/>);
  fireEvent.click(screen.getByRole("button", { name: "Settings for Alpha" }));
  expect(openSettings).toHaveBeenCalledWith("p");
  fireEvent.click(within(screen.getByRole("region", { name: "No workspace" })).getByRole("button", { name: /Add project/ }));
  expect(add).toHaveBeenLastCalledWith(null);
  fireEvent.keyDown(within(screen.getByRole("region", { name: "Personal workspace" })).getByRole("button", { name: /Add project/ }), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "New project…" }));
  expect(add).toHaveBeenLastCalledWith("w");
});
it("moves a project between workspaces by pointer, inserting next to the row it was dropped on", () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const save = vi.fn().mockResolvedValue(true);
  const first = { ...workspace, projects: ["p", "b"] };
  const target = { ...second, projects: ["g"] };
  render(<WorkspaceSettings projects={[project, beta, gamma]} workspaces={[first, target]} disabled={false} onSave={save}/>);
  const handle = screen.getByRole("button", { name: "Move Alpha from Personal" });
  handle.setPointerCapture = vi.fn();
  const gammaRow = screen.getByRole("button", { name: "Move Gamma from Work" }).closest("li")!;
  vi.spyOn(gammaRow, "getBoundingClientRect").mockReturnValue({ top: 100, height: 40 } as DOMRect);
  const hit = vi.fn((): Element | null => gammaRow);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: hit });
  try {
    fireEvent.pointerDown(handle, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(handle, { clientX: 50, clientY: 105 });
    expect(gammaRow.classList.contains("project-reorder-before")).toBe(true);
    fireEvent.pointerUp(handle, { clientX: 50, clientY: 105 });
    expect(save).toHaveBeenCalledExactlyOnceWith([{ ...first, projects: ["b"] }, { ...target, projects: ["p", "g"] }]);
  } finally { vi.unstubAllGlobals(); Reflect.deleteProperty(document, "elementFromPoint"); }
});
it("reorders inside a workspace and inside No workspace with Alt+arrows", () => {
  const save = vi.fn().mockResolvedValue(true);
  const reorder = vi.fn();
  render(<WorkspaceSettings projects={[project, beta, gamma]} workspaces={[{ ...workspace, projects: ["p", "b"] }]} disabled={false} onSave={save} onReorderUnassigned={reorder}/>);
  fireEvent.keyDown(screen.getByRole("button", { name: "Move Alpha from Personal" }), { key: "ArrowDown", altKey: true });
  expect(save).toHaveBeenCalledExactlyOnceWith([{ ...workspace, projects: ["b", "p"] }]);
  fireEvent.keyDown(screen.getByRole("button", { name: "Move Alpha from Personal" }), { key: "ArrowUp", altKey: true });
  expect(save).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(screen.getByRole("button", { name: "Move Gamma" }), { key: "ArrowUp", altKey: true });
  expect(reorder).not.toHaveBeenCalled();
});
it("shows a visible error when a drag move fails to save", async () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const save = vi.fn().mockRejectedValue(new Error("Disk full"));
  render(<WorkspaceSettings projects={[project]} workspaces={[workspace]} disabled={false} onSave={save}/>);
  const handle = screen.getByRole("button", { name: "Move Alpha" });
  handle.setPointerCapture = vi.fn();
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => screen.getByRole("region", { name: "Personal workspace" }) });
  try {
    fireEvent.pointerDown(handle, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(handle, { clientX: 100, clientY: 200 });
    fireEvent.pointerUp(handle, { clientX: 100, clientY: 200 });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Disk full"));
  } finally { vi.unstubAllGlobals(); Reflect.deleteProperty(document, "elementFromPoint"); }
});
