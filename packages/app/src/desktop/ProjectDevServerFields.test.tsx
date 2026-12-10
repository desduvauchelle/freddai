import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DevServerFieldError, ProjectDevServerFields, devServerDraft, parseDevServerDraft, saveProjectWithDevServer } from "./ProjectDevServerFields";
import type { Project } from "./types";

afterEach(cleanup);
const project: Project = { id: "p1", name: "App", path: "/x", color: "#fff", policy: "inherit", account: null, last: null, dev_server: { command: "pnpm dev", port: 5010 } };
const empty = { command: "", port: "", path: "", cwd: "" };

describe("dev server settings", () => {
  it("blocks a command without a port before saving", async () => {
    const invoke = vi.fn();
    const save = saveProjectWithDevServer(invoke, project, { ...empty, command: "pnpm dev" });
    await expect(save).rejects.toBeInstanceOf(DevServerFieldError);
    await expect(save).rejects.toMatchObject({ field: "port", message: "Port is required when a start command is set." });
    expect(invoke).not.toHaveBeenCalled();
  });
  it("blocks a port without a command and an out-of-range port", () => {
    expect(parseDevServerDraft({ ...empty, port: "5010" })).toMatchObject({ field: "command" });
    expect(parseDevServerDraft({ ...empty, command: "x", port: "80" })).toMatchObject({ field: "port" });
  });
  it("clearing both sends dev_server: null", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    await saveProjectWithDevServer(invoke, project, { ...empty, cwd: "  " });
    expect(invoke).toHaveBeenCalledWith("save_project", { project: { ...project, dev_server: null } });
  });
  it("sends the parsed server with optional fields as null", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    await saveProjectWithDevServer(invoke, project, { command: " pnpm dev ", port: "5173", path: "", cwd: "" });
    expect(invoke).toHaveBeenCalledWith("save_project", { project: { ...project, dev_server: { command: "pnpm dev", port: 5173, path: null, cwd: null } } });
  });
  it("returns the saved project and never sends move_warnings back", async () => {
    const saved = { ...project, path: "/y", move_warnings: ["Memory index not updated."] };
    const invoke = vi.fn().mockResolvedValue(saved);
    await expect(saveProjectWithDevServer(invoke, saved, { ...empty })).resolves.toBe(saved);
    expect(invoke.mock.calls[0][1].project).not.toHaveProperty("move_warnings");
    expect(invoke.mock.calls[0][1].project).toMatchObject({ id: "p1", path: "/y" });
  });
  it("passes move_from through to the backend", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    await saveProjectWithDevServer(invoke, { ...project, path: "/y", move_from: "/x" }, { ...empty });
    expect(invoke.mock.calls[0][1].project).toMatchObject({ path: "/y", move_from: "/x" });
  });
  it("round-trips a saved config into the draft and shows the inline error", () => {
    expect(devServerDraft({ command: "pnpm dev", port: 5010, path: "/app", cwd: null })).toEqual({ command: "pnpm dev", port: "5010", path: "/app", cwd: "" });
    render(<ProjectDevServerFields draft={empty} onChange={() => {}} error={{ field: "port", message: "Port is required when a start command is set." }} />);
    expect(screen.getByRole("alert").textContent).toBe("Port is required when a start command is set.");
    expect(screen.getByLabelText("Port").getAttribute("aria-invalid")).toBe("true");
  });
});
