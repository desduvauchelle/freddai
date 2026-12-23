import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { SkillsSettings } from "./SkillsSettings";
import type { Project } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(cleanup);
const mocked = vi.mocked(invoke);
const cell = (status: string, detail?: string) => ({ status, detail });
const list = {
  storePath: "/store", errors: [], brokenLinks: [],
  harnesses: [{ id: "claude", label: "Claude Code", readsAgentsDir: false, supportsToggle: true }, { id: "codex", label: "Codex", readsAgentsDir: true, supportsToggle: false }],
  budget: { perHarness: { claude: 7000, codex: 100 }, caps: { claude: 8000, codex: 8000 } },
  skills: [
    { id: "ext1", name: "found-skill", description: "External one", scope: "global", managed: false, source: { kind: "external", path: "/x" }, path: "/x", locations: ["/h/.claude/skills/found-skill"], foundOn: { agents: ["claude"], shared: false }, harnesses: { claude: cell("native"), codex: cell("hidden") }, lint: [], descriptionChars: 12 },
    { id: "ext2", name: "found-skill", description: "External one (copy)", scope: "global", managed: false, source: { kind: "external", path: "/y" }, path: "/y", locations: ["/h/.agents/skills/found-skill"], foundOn: { agents: [], shared: true }, harnesses: { claude: cell("hidden"), codex: cell("linked") }, lint: [], descriptionChars: 12 },
    { id: "m1", name: "my-skill", description: "Managed one", scope: "global", managed: true, source: { kind: "local", path: "/m" }, path: "/m", harnesses: { claude: { ...cell("linked"), enabled: true }, codex: cell("conflict", "real directory") }, lint: ["too long"], descriptionChars: 11 },
  ],
};
const projects = [{ id: "p", name: "Proj", path: "/proj" }] as unknown as Project[];
let handler: (req: Record<string, unknown>) => unknown;
beforeEach(() => { handler = r => r.action === "list" ? list : {}; mocked.mockReset(); mocked.mockImplementation(async (_c, args) => handler((args as { request: Record<string, unknown> }).request) as never); });

it("lists managed first with matrix statuses and budget", async () => {
  render(<SkillsSettings native projects={projects} />);
  await screen.findByText("my-skill");
  const rows = screen.getAllByRole("row").slice(1);
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("my-skill");
  expect(rows[0].querySelector('[data-status="conflict"]')?.getAttribute("title")).toBe("real directory");
  expect(rows[1].querySelector('[data-status="native"]')).not.toBeNull();
  expect(rows[1].querySelector('[data-status="linked"]')).not.toBeNull();
  expect(screen.getByText(/Claude Code listing ≈ 7,000 \/ 8,000 chars/)).toBeTruthy();
  expect(mocked).toHaveBeenCalledWith("skills", { request: expect.objectContaining({ action: "list", project: null }) });
});

it("Move to Master Chief calls adopt then relists", async () => {
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("button", { name: "found-skill locations" }));
  await userEvent.click((await screen.findAllByRole("button", { name: "Move to Master Chief" }))[0]);
  await waitFor(() => expect(mocked).toHaveBeenCalledWith("skills", { request: expect.objectContaining({ action: "adopt", id: "ext1" }) }));
  await waitFor(() => expect(mocked.mock.calls.filter(c => (c[1] as { request: { action: string } }).request.action === "list").length).toBe(2));
});

it("create form rejects a bad name client-side", async () => {
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("button", { name: "Create skill" }));
  await userEvent.type(screen.getByLabelText("Skill name"), "Bad_Name");
  expect(screen.getByText(/lowercase letters, digits and hyphens/)).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(mocked.mock.calls.some(c => (c[1] as { request: { action: string } }).request.action === "create")).toBe(false);
});

it("shows backend error strings verbatim", async () => {
  handler = r => { if (r.action === "list") return list; throw "skill_exists: found-skill"; };
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("button", { name: "found-skill locations" }));
  await userEvent.click((await screen.findAllByRole("button", { name: "Move to Master Chief" }))[0]);
  expect((await screen.findByRole("alert")).textContent).toBe("skill_exists: found-skill");
});

it("tells non-native users", () => {
  render(<SkillsSettings native={false} projects={[]} />);
  expect(screen.getByText("Skills need the Mac app.")).toBeTruthy();
});

it("toggling a harness switch calls setEnabled then relists", async () => {
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("switch", { name: "my-skill enabled for Claude Code" }));
  await waitFor(() => expect(mocked).toHaveBeenCalledWith("skills", { request: expect.objectContaining({ action: "setEnabled", id: "m1", harness: "claude", enabled: false }) }));
  await waitFor(() => expect(mocked.mock.calls.filter(c => (c[1] as { request: { action: string } }).request.action === "list").length).toBe(2));
});

it("groups same-name skills with a differs badge and expandable locations", async () => {
  render(<SkillsSettings native projects={projects} />);
  await screen.findByText("my-skill");
  expect(screen.getAllByText("found-skill")).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "found-skill locations" }));
  expect(screen.getByText("/x")).toBeTruthy(); expect(screen.getByText("/y")).toBeTruthy();
  expect(screen.getAllByText("differs")).toHaveLength(1);
});

it("search filters by name and description and the Problems chip narrows", async () => {
  render(<SkillsSettings native projects={projects} />);
  await screen.findByText("my-skill");
  expect(screen.getByText("Showing 2 of 2")).toBeTruthy();
  await userEvent.type(screen.getByLabelText("Search skills"), "MANAGED");
  expect(screen.getByText("Showing 1 of 2")).toBeTruthy(); expect(screen.queryByText("found-skill")).toBeNull();
  await userEvent.clear(screen.getByLabelText("Search skills"));
  await userEvent.click(screen.getByRole("button", { name: "Problems" }));
  expect(screen.getByText("Showing 1 of 2")).toBeTruthy(); expect(screen.queryByText("found-skill")).toBeNull();
  expect(screen.queryByRole("button", { name: "Plugins" })).toBeNull();
});

it("does not render plugin-sourced skills", async () => {
  const plugin = { id: "p1", name: "plugin-skill", description: "From a plugin", scope: "global", managed: false, source: { kind: "plugin", path: "/p" }, path: "/p", harnesses: { claude: cell("native"), codex: cell("hidden") }, lint: [], descriptionChars: 5 };
  handler = r => r.action === "list" ? { ...list, skills: [...list.skills, plugin] } : {};
  render(<SkillsSettings native projects={projects} />);
  await screen.findByText("my-skill");
  expect(screen.queryByText("plugin-skill")).toBeNull();
  expect(screen.getByText("Showing 2 of 2")).toBeTruthy();
  expect(screen.getByText(/Plugin skills are managed in Agent config/)).toBeTruthy();
});

it("create form shows name validation only after touch or submit", async () => {
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("button", { name: "Create skill" }));
  expect(screen.queryByText("Name is required.")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(screen.getByText("Name is required.")).toBeTruthy();
});

const confirmMock = (v: boolean) => vi.spyOn(window, "confirm").mockReturnValue(v);
const calls = (action: string) => mocked.mock.calls.map(c => (c[1] as { request: Record<string, unknown> }).request).filter(r => r.action === action);
const unmanaged = { ...list, skills: [list.skills[0]] };
const solo = { ...list, skills: [{ ...list.skills[0], source: { kind: "external", path: "/x" } }, list.skills[2]] };

it("shows a broken-link panel with Remove link and Remove all", async () => {
  const links = [{ kind: "broken_link", name: "a", path: "/Users/me/.claude/skills/a", dir: "/Users/me/.claude/skills", target: "../../.agents/skills/a" }, { kind: "broken_link", name: "b", path: "/Users/me/.claude/skills/b", dir: "/Users/me/.claude/skills", target: "/old/b" }];
  let removeFails = false;
  handler = r => { if (r.action === "list") return { ...list, brokenLinks: links, errors: ["broken_link: /x points to a missing target", "other problem"] }; if (r.action === "removeBrokenLink" && removeFails) throw "not_a_broken_link: nope"; return {}; };
  render(<SkillsSettings native projects={projects} />);
  const panel = await screen.findByRole("group", { name: "Broken links" });
  expect(panel.textContent).toContain("~/.claude/skills");
  expect(panel.textContent).toContain("points to a folder that no longer exists");
  expect(screen.queryByText(/broken_link:/)).toBeNull(); expect(screen.getByText("other problem")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: /Remove link a in/ }));
  await waitFor(() => expect(calls("removeBrokenLink")).toEqual([expect.objectContaining({ path: "/Users/me/.claude/skills/a" })]));
  await userEvent.click(screen.getByRole("button", { name: "Remove all" }));
  await waitFor(() => expect(calls("removeBrokenLink")).toHaveLength(3));
  removeFails = true;
  await userEvent.click(screen.getAllByRole("button", { name: /Remove link b in/ })[0]);
  await waitFor(() => expect(panel.textContent).toContain("not_a_broken_link: nope"));
});

it("hides the broken-link panel when there are no problems", async () => {
  render(<SkillsSettings native projects={projects} />);
  await screen.findByText("my-skill");
  expect(screen.queryByRole("group", { name: "Broken links" })).toBeNull();
});

it("uses the configured assistant name instead of a hardcoded one", async () => {
  render(<SkillsSettings native projects={projects} assistantName="Freddie" />);
  await screen.findByText("my-skill");
  const rows = screen.getAllByRole("row").slice(1);
  expect(rows[0].querySelector('[data-testid="installed-in"]')?.textContent).toBe("Freddie library");
  expect(screen.getByRole("button", { name: "Freddie library" })).toBeTruthy();
  await userEvent.click(await screen.findByRole("button", { name: "found-skill locations" }));
  expect(screen.getAllByRole("button", { name: "Move to Freddie" }).length).toBeGreaterThan(0);
  expect(document.body.textContent).not.toMatch(/Freddy|Master Chief/);
});

it("shows one Installed in label per skill and location filters", async () => {
  render(<SkillsSettings native projects={projects} />);
  await screen.findByText("my-skill");
  const rows = screen.getAllByRole("row").slice(1);
  expect(rows[0].querySelector('[data-testid="installed-in"]')?.textContent).toBe("Master Chief library");
  expect(rows[1].querySelector('[data-testid="installed-in"]')?.textContent).toBe("Shared folder + Claude copy");
  for (const n of ["Master Chief library", "Shared folder", "Single agent", "Problems"]) expect(screen.getByRole("button", { name: n })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Single agent" })); expect(screen.getAllByRole("row").slice(1)).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "All" })); await userEvent.selectOptions(screen.getByLabelText("Filter by agent"), "codex");
  expect(screen.getAllByRole("row").slice(1).length).toBeGreaterThan(0);
  expect(screen.getAllByTitle(/has no per-skill setting/).length).toBeGreaterThan(0);
});

it("master switch on a managed skill calls setAllEnabled", async () => {
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("switch", { name: "Turn my-skill on/off for all agents" }));
  await waitFor(() => expect(calls("setAllEnabled")).toEqual([expect.objectContaining({ id: "m1", enabled: false })]));
});

it("master switch on an external skill confirms, adopts, then turns it off", async () => {
  const confirm = confirmMock(true);
  handler = r => r.action === "list" ? solo : r.action === "adopt" ? { id: "global:found-skill" } : {};
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("switch", { name: "Turn found-skill on/off for all agents" }));
  expect(confirm.mock.calls[0][0]).toContain("Move to Master Chief and turn off?");
  await waitFor(() => expect(calls("setAllEnabled")).toEqual([expect.objectContaining({ id: "global:found-skill", enabled: false })]));
  expect(calls("adopt")).toEqual([expect.objectContaining({ id: "ext1" })]);
  confirm.mockRestore();
});

it("external master switch stays on and shows the error when adopt fails", async () => {
  const confirm = confirmMock(true);
  handler = r => { if (r.action === "list") return solo; if (r.action === "adopt") throw "skill_exists: found-skill"; return {}; };
  render(<SkillsSettings native projects={projects} />);
  const sw = await screen.findByRole("switch", { name: "Turn found-skill on/off for all agents" });
  await userEvent.click(sw);
  expect((await screen.findByRole("alert")).textContent).toBe("skill_exists: found-skill");
  expect(calls("setAllEnabled")).toHaveLength(0); expect(sw.getAttribute("aria-checked")).toBe("true");
  confirm.mockRestore();
});

it("Delete confirms with every path then calls deleteExternal", async () => {
  const confirm = confirmMock(true);
  handler = r => r.action === "list" ? unmanaged : {};
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("button", { name: "Delete from agent folders" }));
  const text = confirm.mock.calls[0][0] as string;
  expect(text).toContain("/h/.claude/skills/found-skill"); expect(text).toContain("Folders are moved to Master Chief's trash folder and can be restored from there:");
  await waitFor(() => expect(calls("deleteExternal")).toEqual([expect.objectContaining({ id: "ext1", paths: ["/h/.claude/skills/found-skill"] })]));
  confirm.mockRestore();
});

it("Delete does nothing when the confirmation is declined", async () => {
  const confirm = confirmMock(false);
  handler = r => r.action === "list" ? unmanaged : {};
  render(<SkillsSettings native projects={projects} />);
  await userEvent.click(await screen.findByRole("button", { name: "Delete from agent folders" }));
  expect(calls("deleteExternal")).toHaveLength(0); confirm.mockRestore();
});

it("Move to Master Chief is disabled with a reason when the name is already in the library", async () => {
  const dup = { ...list, skills: [list.skills[0], { ...list.skills[2], name: "found-skill" }] };
  handler = r => r.action === "list" ? dup : {};
  render(<SkillsSettings native projects={projects} />);
  await screen.findByRole("switch", { name: "Turn found-skill on/off for all agents" });
  const btn = screen.getByRole("button", { name: "found-skill locations" }); await userEvent.click(btn);
  const move = screen.getAllByRole("button", { name: "Move to Master Chief" })[0] as HTMLButtonElement;
  expect(move.disabled).toBe(true); expect(move.title).toContain("already exists in Master Chief's library");
});
