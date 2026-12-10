import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../types";

const api = vi.hoisted(() => ({ notes: vi.fn(), noteRead: vi.fn(), noteWrite: vi.fn(), noteDelete: vi.fn() }));
vi.mock("./api", () => ({ commanderApi: api }));

import { CommanderTools } from "./CommanderTools";

const projects: Project[] = [{ id: "cmd", name: "Commander", path: "/c", color: "#888", policy: "inherit", account: null, last: null, kind: "commander" }];
const data = { state: null, proposals: [], todos: [], activity: [], activityError: "", exists: true, error: "", loaded: true, refresh: vi.fn(async () => {}), ensure: vi.fn(async () => null) } as never;
const summary = (name: string) => ({ name, title: name, updated_at: "2026-11-07T10:00:00Z", preview: `${name} preview` });

function renderNotes() {
  render(<CommanderTools data={data} projects={projects} commanderId="cmd" initialTab="notes" onOpenThread={vi.fn()} onClose={vi.fn()} />);
}

beforeEach(() => {
  api.notes.mockResolvedValue([summary("alpha"), summary("beta")]);
  api.noteRead.mockImplementation(async (name: string) => ({ name, body: `# ${name}` }));
  api.noteDelete.mockResolvedValue({ name: "alpha", deleted: true });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("deletes a note from the editor through an inline confirm", async () => {
  renderNotes();
  fireEvent.click(await screen.findByText("alpha preview"));
  const del = await screen.findByRole("button", { name: "Delete" });
  expect(screen.getByRole("button", { name: "Save note" })).toBeTruthy();
  fireEvent.click(del);
  expect(api.noteDelete).not.toHaveBeenCalled();
  const group = screen.getByRole("group", { name: "Confirm delete" });
  expect(within(group).getByText("Delete this note?")).toBeTruthy();
  api.notes.mockResolvedValue([summary("beta")]);
  fireEvent.click(within(group).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(api.noteDelete).toHaveBeenCalledWith("alpha", undefined));
  await waitFor(() => expect(screen.queryByText("alpha preview")).toBeNull());
  expect(screen.getByText("beta preview")).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Note (markdown)" })).toBeNull();
  expect(screen.queryByRole("group", { name: "Confirm delete" })).toBeNull();
});

it("cancel keeps the note", async () => {
  renderNotes();
  fireEvent.click(await screen.findByText("alpha preview"));
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(api.noteDelete).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
});

it("the row trash button selects the note and opens the confirm", async () => {
  renderNotes();
  const trash = await screen.findAllByRole("button", { name: "Delete note" });
  expect(trash).toHaveLength(2);
  fireEvent.click(trash[1]);
  expect(await screen.findByRole("group", { name: "Confirm delete" })).toBeTruthy();
  expect(api.noteRead).toHaveBeenCalledWith("beta", undefined);
  fireEvent.click(within(screen.getByRole("group", { name: "Confirm delete" })).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(api.noteDelete).toHaveBeenCalledWith("beta", undefined));
});

it("shows the error and keeps the note when delete fails", async () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  api.noteDelete.mockRejectedValue(new Error("Note \"alpha\" not found"));
  renderNotes();
  fireEvent.click(await screen.findByText("alpha preview"));
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
  fireEvent.click(within(screen.getByRole("group", { name: "Confirm delete" })).getByRole("button", { name: "Delete" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Couldn't delete note");
  expect(alert.textContent).toContain("not found");
  expect(spy).toHaveBeenCalled();
  expect(screen.getByText("alpha preview")).toBeTruthy();
  spy.mockRestore();
});
