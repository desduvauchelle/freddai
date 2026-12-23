// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { resetCommanderStore } from "./commander/useCommander";
import { HomeView } from "./HomeView";
import { resolveHomeLaunch, type HomeLaunchPlan } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Project, Session } from "./types";

const pins = vi.hoisted(() => ({ renders: 0 }));
// One PinControl per ThreadRow: its render count is the number of row renders.
vi.mock("../conversation/PinControl", () => ({ PinControl: ({ pinned, onToggle }: { pinned: boolean; onToggle: (p: boolean) => void }) => { pins.renders++; return <button type="button" data-testid="pin" onClick={() => onToggle(!pinned)} />; } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (cmd: string, args: { date: string }) => cmd.startsWith("commander_") ? null : ({ date: args.date, summary: null, running: false, error: null, threads: 0 })) }));
vi.mock("./Dormouse", () => ({ Dormouse: ({ label }: { label: string }) => <div data-testid="dormouse" aria-label={label} /> }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
HTMLElement.prototype.scrollIntoView ??= () => {};
afterEach(() => { cleanup(); resetDrafts(); localStorage.clear(); resetCommanderStore(); pins.renders = 0; });

const NOW = new Date(2026, 10, 4, 15, 0).getTime();
const project = (id: string, name: string): Project => ({ id, name, path: `/p/${id}`, color: "#888", policy: "inherit", account: null, last: null }) as Project;
const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" } as Account;
const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Title ${id}`, project: "alpha", account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null, ...over }) as Session;
const db = () => ({ accounts: [account], projects: [project("alpha", "Alpha")], sessions: [], preferences: { last_selected: "a" } }) as never;
const view = (sessions: Session[], handlers: { onOpenThread: (id: string) => void; onTogglePin: (id: string, pinned: boolean) => void }, read: Record<string, number> = {}) => <HomeView
  sessions={sessions} projects={[project("alpha", "Alpha")]} accounts={[account]} now={NOW} canCreate read={read} onNewThread={vi.fn()} resolveLaunch={vi.fn((id: string): HomeLaunchPlan => resolveHomeLaunch(db(), id, "bypass"))}
  onAddProject={vi.fn()} onCreateThread={vi.fn(async () => {})} onRespond={vi.fn(async () => {})} {...handlers} {...({} as object)} />;
const threads = () => ["t1", "t2", "t3"].map(id => thread(id));

describe("StudioHome thread rows", () => {
  it("renders no row when a snapshot replaces the sessions array with unchanged content and new inline handlers", () => {
    const { rerender } = render(view(threads(), { onOpenThread: vi.fn(), onTogglePin: vi.fn() }));
    const rows = document.querySelectorAll(".studio-row").length;
    expect(rows).toBeGreaterThan(0);
    pins.renders = 0;
    rerender(view(threads(), { onOpenThread: vi.fn(), onTogglePin: vi.fn() }));
    rerender(view(threads(), { onOpenThread: vi.fn(), onTogglePin: vi.fn() }));
    expect(pins.renders).toBe(0);
  });

  it("renders only the row whose thread changed", () => {
    const { rerender } = render(view(threads(), { onOpenThread: vi.fn(), onTogglePin: vi.fn() }));
    const total = document.querySelectorAll('[data-testid="pin"]').length;
    pins.renders = 0;
    rerender(view([thread("t1"), thread("t2", { title: "Renamed" }), thread("t3")], { onOpenThread: vi.fn(), onTogglePin: vi.fn() }));
    expect(pins.renders).toBeGreaterThan(0);
    expect(pins.renders).toBeLessThan(total);
    expect(screen.getAllByText("Renamed").length).toBeGreaterThan(0);
  });

  it("clicks act on the latest handlers and the current thread data after a re-render", () => {
    const oldOpen = vi.fn(), oldPin = vi.fn(), open = vi.fn(), pin = vi.fn();
    const { rerender } = render(view(threads(), { onOpenThread: oldOpen, onTogglePin: oldPin }));
    rerender(view([thread("t1"), thread("t2", { title: "Renamed", pinned: false }), thread("t3")], { onOpenThread: open, onTogglePin: pin }));
    const row = screen.getAllByText("Renamed").map(el => el.closest(".studio-row")).find(Boolean)!;
    fireEvent.click(row.querySelector(".studio-row-open")!);
    expect(open).toHaveBeenCalledWith("t2");
    fireEvent.click(row.querySelector('[data-testid="pin"]')!);
    expect(pin).toHaveBeenCalledWith("t2", true);
    expect(oldOpen).not.toHaveBeenCalled();
    expect(oldPin).not.toHaveBeenCalled();
  });
});
