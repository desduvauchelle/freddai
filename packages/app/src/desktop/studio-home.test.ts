import { describe, expect, it } from "vitest";
import { STUDIO_OFFICE_HEIGHT_DEFAULT, applyStudioQuery, chatCount, clampOfficeHeight, parseOfficeHeight, flattenStudioGroups, groupStudioEntries, matchesQuery, orderStudioRecent, overviewSections, parseStudioView, radarThreads, runningCount, workspaceNameFor } from "./studio-home";
import { homeProjects } from "./HomeView";
import type { Project, Session, Workspace } from "./types";

const NOW = new Date(2026, 10, 4, 15, 0).getTime();
const project = (id: string, name: string, over: Partial<Project> = {}): Project => ({ id, name, path: `/p/${id}`, color: "#888", policy: "inherit", account: null, last: null, ...over });
const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Title ${id}`, project: "alpha", account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null, ...over });
const projects = [project("alpha", "Alpha"), project("beta", "Beta Site"), project("gamma", "Gamma")];
const workspaces: Workspace[] = [{ id: "w1", name: "Client work", projects: ["beta"] } as Workspace];

describe("view parsing", () => {
  it("defaults to the project view", () => {
    expect(parseStudioView("overview")).toBe("overview");
    expect(parseStudioView("scout")).toBe("scout");
    expect(parseStudioView("x")).toBe("project");
    expect(parseStudioView("workspace")).toBe("project");
  });
});

describe("search", () => {
  it("matches every word, case-insensitively", () => {
    expect(matchesQuery("beta SITE", "Beta Site")).toBe(true);
    expect(matchesQuery("beta zzz", "Beta Site")).toBe(false);
    expect(matchesQuery("  ", "anything")).toBe(true);
  });
  it("keeps all threads for a matching project name, only hits otherwise, and drops the rest", () => {
    const sessions = [thread("1", { project: "alpha", title: "Fix login" }), thread("2", { project: "alpha", title: "Docs" }), thread("3", { project: "beta", title: "Login page" })];
    const entries = homeProjects(sessions, projects, NOW, [], 0);
    expect(applyStudioQuery(entries, sessions, "", 5).map(e => [e.project.id, e.recent.length])).toEqual([["alpha", 2], ["beta", 1], ["gamma", 0]]);
    expect(applyStudioQuery(entries, sessions, "alpha", 5).map(e => [e.project.id, e.recent.length])).toEqual([["alpha", 2]]);
    const login = applyStudioQuery(entries, sessions, "login", 5);
    expect(login.map(e => e.project.id)).toEqual(["alpha", "beta"]);
    expect(login[0].recent.map(t => t.id)).toEqual(["1"]);
  });
  it("searches launches still sending", () => {
    const entries = homeProjects([], projects, NOW, [{ id: "p1", project: "gamma", title: "Brand new idea" }], 0);
    expect(applyStudioQuery(entries, [], "idea", 3).map(e => e.project.id)).toEqual(["gamma"]);
  });
});

describe("ordering, counts and overview", () => {
  const sessions = [
    thread("old", { updated: NOW - 9000 }),
    thread("run", { status: "running", updated: NOW - 5000 }),
    thread("pin", { pinned: true, updated: NOW - 8000 }),
    thread("gone", { archived: true }),
    thread("b1", { project: "beta", status: "running" }),
  ];
  it("puts pinned first, then running, then recency", () => {
    expect(orderStudioRecent(sessions.slice(0, 3)).map(t => t.id)).toEqual(["pin", "run", "old"]);
  });
  it("counts live chats and running threads per project", () => {
    expect(chatCount(sessions, "alpha")).toBe(3);
    expect(chatCount(sessions, "beta")).toBe(1);
    expect(runningCount(sessions, "alpha")).toBe(1);
  });
  it("groups the cross-project feed into pinned, running, recent without repeats", () => {
    const o = overviewSections(sessions, new Set(["alpha", "beta"]));
    expect(o.pinned.map(t => t.id)).toEqual(["pin"]);
    expect(o.running.map(t => t.id).sort()).toEqual(["b1", "run"]);
    expect(o.recent.map(t => t.id)).toEqual(["old"]);
    expect(overviewSections(sessions, new Set(["beta"])).running.map(t => t.id)).toEqual(["b1"]);
    expect(overviewSections(sessions, new Set(["alpha"]), "old").recent.map(t => t.id)).toEqual(["old"]);
  });
  it("builds the pinned and running radar", () => {
    expect(radarThreads(sessions, new Set(["alpha", "beta"])).map(t => t.id)).toEqual(["pin", "b1", "run"]);
  });
});

describe("workspace grouping", () => {
  it("groups under workspace names with Other last, and names the badge", () => {
    const entries = homeProjects([], projects, NOW, [], 0);
    const groups = groupStudioEntries(entries, workspaces);
    expect(groups.map(g => [g.name, g.entries.map(e => e.project.id)])).toEqual([["Client work", ["beta"]], ["Other projects", ["alpha", "gamma"]]]);
    expect(flattenStudioGroups(groups).map(e => e.project.id)).toEqual(["beta", "alpha", "gamma"]);
    expect(workspaceNameFor("beta", workspaces)).toBe("Client work");
    expect(workspaceNameFor("alpha", workspaces)).toBeNull();
  });
  it("puts pinned projects in a leading Pinned group", () => {
    const entries = homeProjects([], [project("alpha", "Alpha", { dashboard_pinned: true }), project("beta", "Beta Site")], NOW, [], 0);
    expect(groupStudioEntries(entries, undefined).map(g => g.name)).toEqual(["Pinned", "Other projects"]);
  });
});

describe("office height", () => {
  it("clamps to 200-900 and falls back to 420 for junk", () => {
    expect(clampOfficeHeight(50)).toBe(200);
    expect(clampOfficeHeight(5000)).toBe(900);
    expect(parseOfficeHeight("640")).toBe(640);
    expect(parseOfficeHeight(null)).toBe(STUDIO_OFFICE_HEIGHT_DEFAULT);
    expect(parseOfficeHeight("abc")).toBe(420);
  });
});
