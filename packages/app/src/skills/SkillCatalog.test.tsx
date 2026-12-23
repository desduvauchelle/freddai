import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { SkillsSettings } from "../desktop/SkillsSettings";
import type { Project } from "../desktop/types";
import { SkillCatalog, type CatalogRequest } from "./SkillCatalog";
import catalog from "./catalog.json";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
afterEach(cleanup);
const projects = [{ id: "p", name: "Sample", path: "/fixture" }] as Project[];
const source = "anthropics/skills/skills/pdf";

async function browse(fail?: string) {
  const skills = [{ scope: "global", name: "vercel-react-best-practices", source: { kind: "plugin" } }];
  const installs: unknown[] = [];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    expect(command).toBe("skills");
    const { request } = args as { request: { action: string; scope: string } };
    if (request.action === "list") return { skills: [...skills], errors: [], harnesses: [], budget: { caps: {} } };
    installs.push(request);
    if (fail) throw new Error(fail);
    const row = { name: "pdf", scope: request.scope, source: { kind: "git" }, managed: true, description: "", harnesses: {}, lint: [] };
    skills.push(row);
    return row;
  });
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(screen.getByRole("button", { name: "Browse skills" }));
  await screen.findByText("Installed · global");
  return installs;
}

it("browses verified paths, blocks a plugin alias, searches across metadata and clears an empty result without installing", async () => {
  const installs = await browse();
  expect(screen.getAllByRole("listitem")).toHaveLength(catalog.length);
  expect(screen.queryByRole("button", { name: "Install React best practices" })).toBeNull();
  expect(screen.getByRole("link", { name: source }).getAttribute("href")).toBe("https://github.com/anthropics/skills/tree/main/skills/pdf");
  const input = screen.getByLabelText("Search catalog");
  await userEvent.type(input, "Anthropic python tables");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  await userEvent.type(input, "zzz");
  await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(catalog.length);
  expect(installs).toEqual([]);
});

it("installs only the selected subtree and project, refreshes the library and preserves manual setup", async () => {
  const installs = await browse();
  await userEvent.selectOptions(screen.getByRole("combobox"), "p");
  await userEvent.dblClick(screen.getByRole("button", { name: "Install PDF tools" }));
  await screen.findByText("Installed · project");
  expect(installs).toEqual([{ action: "install", project: "/fixture", scope: "project", source, skill: "skills/pdf", replace: false }]);
  expect(screen.queryByRole("button", { name: "Install PDF tools" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "My skills" }));
  await screen.findByText("pdf");
  await userEvent.click(screen.getByRole("button", { name: "Install from GitHub" }));
  expect(screen.getByLabelText("Skill source")).toBeTruthy();
});

it.each(["skill_exists: pdf", "git_failed: offline"])("surfaces %s without offering replacement or repeating an install", async failure => {
  const installs = await browse(failure);
  await userEvent.click(screen.getByRole("button", { name: "Install PDF tools" }));
  expect((await screen.findByRole("alert")).textContent).toContain(failure);
  expect(screen.queryByText("Replace existing skill")).toBeNull();
  await userEvent.click(screen.getByText("Refresh installed skills"));
  expect(installs).toHaveLength(1);
});

it("ignores a stale global list and sends the paired Mac only the chosen ID and bundled source", async () => {
  let resolve!: (sources: string[]) => void;
  const client = vi.fn(async (request: CatalogRequest) => {
    if (!request.project) return new Promise<string[]>(done => { resolve = done; });
    return request.action === "install" ? [request.source] : [];
  });
  render(<SkillCatalog projects={projects} client={client} />);
  await userEvent.selectOptions(screen.getByRole("combobox"), "p");
  resolve([source]);
  await userEvent.click(screen.getByRole("button", { name: "Install PDF tools" }));
  await waitFor(() => expect(client).toHaveBeenLastCalledWith({ action: "install", project: "p", source }));
  await screen.findByText("Installed · project");
});

it("keeps browsing available when status fails and disables installs", async () => {
  render(<SkillCatalog projects={projects} client={async () => { throw new Error("Mac unavailable"); }} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Mac unavailable");
  expect(screen.getByRole("button", { name: "Install PDF tools" }).hasAttribute("disabled")).toBe(true);
});
