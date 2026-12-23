import type { ComponentProps } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCommanderStore } from "./commander/useCommander";
import { HomeView } from "./HomeView";
import { resolveHomeLaunch, type HomeLaunchPlan } from "./home-launch";
import type { Account, Project, Session } from "./types";

const renders = vi.hoisted(() => new Map<string, number>());
// Counts how often each tile's ProjectTile is asked to render (a bailed-out tile never reaches it).
vi.mock("./ProjectTile", async () => {
  const actual = await vi.importActual<typeof import("./ProjectTile")>("./ProjectTile");
  const Real = actual.ProjectTile;
  return { ProjectTile: (props: ComponentProps<typeof Real>) => { renders.set(props.project.name, (renders.get(props.project.name) ?? 0) + 1); return <Real {...props} />; } };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string) => cmd.startsWith("commander_") ? null : null) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
afterEach(() => { cleanup(); resetCommanderStore(); renders.clear(); });

const NOW = new Date(2026, 10, 4, 15, 0).getTime();
const project = (id: string, name: string): Project => ({ id, name, path: `/p/${id}`, color: "#888", policy: "inherit", account: null, last: null });
const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Title ${id}`, project: "alpha", account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null, ...over });
const db = { accounts: [account], projects: [], sessions: [], preferences: { last_selected: "a" } } as never;
const projects = [project("alpha", "Alpha"), project("beta", "Beta"), project("gamma", "Gamma")];
const sessions = [thread("1"), thread("2", { project: "beta" }), thread("3", { project: "gamma" })];

/** Everything the host rebuilds on each of its renders: fresh array copies, fresh inline callbacks, a fresh clock. */
const hostProps = (list: Session[], clock: number) => ({
  sessions: [...list], projects: [...projects], accounts: [account], now: clock, canCreate: true, read: {},
  onNewThread: (_id: string) => {}, onOpenThread: (_id: string) => {}, onTogglePin: (_id: string, _pinned: boolean) => {}, threadMenu: () => null,
  onOpenProjectSettings: (_id: string) => {}, onSetProjectHidden: () => {}, onSetProjectPinned: () => {},
  onCreateThread: async () => {}, onAddProject: () => {}, onRespond: async () => {},
  resolveLaunch: (id: string): HomeLaunchPlan => resolveHomeLaunch(db, id, "bypass"),
  queuedThreadIds: new Set<string>(), native: false,
});

describe("HomeView tile renders", () => {
  it("does not re-render any ProjectTile when the host re-renders with the same data", () => {
    const { rerender } = render(<HomeView {...hostProps(sessions, NOW)} />);
    expect([...renders.keys()].sort()).toEqual(["Alpha", "Beta", "Gamma"]);
    const before = new Map(renders);
    for (let i = 1; i <= 5; i++) rerender(<HomeView {...hostProps(sessions, NOW + i * 40)} />);
    expect(new Map(renders)).toEqual(before);
  });

  it("re-renders only the tile whose project changed", () => {
    const { rerender } = render(<HomeView {...hostProps(sessions, NOW)} />);
    const before = new Map(renders);
    const next = [...sessions, thread("4", { project: "beta", status: "running", updated: NOW })];
    rerender(<HomeView {...hostProps(next, NOW + 100)} />);
    expect(renders.get("Beta")!).toBeGreaterThan(before.get("Beta")!);
    expect(renders.get("Alpha")).toBe(before.get("Alpha"));
    expect(renders.get("Gamma")).toBe(before.get("Gamma"));
  });
});
