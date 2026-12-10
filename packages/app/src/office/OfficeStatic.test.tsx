import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Office } from "./index";
import { officeRenderStats } from "./Office";
import type { Project, Session } from "../desktop/types";

const NOW = new Date(2026, 10, 4, 15, 0).getTime();
const project = (id: string, name: string): Project => ({ id, name, path: `/p/${id}`, color: "#888888", policy: "inherit", account: null, last: null });
const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Title ${id}`, project: "alpha", account: "a", status: "running", updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null, ...over });
const projects = [project("alpha", "Alpha"), project("beta", "Beta")];
const sessions = [thread("1"), thread("2", { project: "beta", status: "waiting" })];
afterEach(() => { cleanup(); vi.useRealTimers(); });

const at = (name: RegExp) => (screen.getByRole("button", { name }).querySelector(".office-char > g") as SVGGElement).getAttribute("transform")!;

it("keeps the static scene (patterns, rooms, furniture) out of the walker frame loop", () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  const props = { variant: "mini" as const, projects, now: NOW, onOpenThread: vi.fn() };
  const { rerender } = render(<Office {...props} sessions={sessions} />);
  act(() => { vi.advanceTimersByTime(3000); });
  rerender(<Office {...props} sessions={[...sessions, thread("3")]} />);
  // Pattern fills live only in the floors svg; the static and walker svgs hold no <pattern>.
  const statics = document.querySelector("svg.office-floors")!, walkers = document.querySelector("svg.office-walkers")!;
  expect(statics.querySelectorAll("pattern").length).toBeGreaterThan(0);
  expect(walkers.querySelectorAll("pattern").length).toBe(0);
  expect(walkers.querySelector(".office-agent")).toBeTruthy();
  // Let the new walker clear its waiting spot (a discrete "departing" change is allowed to re-render once).
  act(() => { vi.advanceTimersByTime(500); });
  const before = officeRenderStats.staticScene, start = at(/Title 3/);
  const seen = new Set<string>();
  for (let i = 0; i < 10; i++) { act(() => { vi.advanceTimersByTime(100); }); seen.add(at(/Title 3/)); }
  expect(at(/Title 3/)).not.toBe(start);
  expect(seen.size).toBeGreaterThanOrEqual(5); // walker moved on many ticks...
  expect(officeRenderStats.staticScene).toBe(before); // ...without the static scene re-rendering once
});

it("keeps pattern floors in their own svg with no animated elements", () => {
  render(<Office variant="mini" projects={projects} now={NOW} onOpenThread={vi.fn()} sessions={[...sessions, thread("3", { status: "failed" })]} />);
  const floors = document.querySelector("svg.office-floors")!;
  expect(floors.querySelectorAll("pattern").length).toBeGreaterThan(0);
  expect(floors.querySelectorAll(".office-floor").length).toBeGreaterThan(0);
  const animated = ["scroll", "paw-l", "paw-r", "cursor", "attn", "steam", "puff", "flame", "z", "listener"].map(c => `.office-${c}`).join(",");
  expect(floors.querySelectorAll(animated).length).toBe(0);
  expect(document.querySelector("svg.office-static")!.querySelectorAll("pattern").length).toBe(0);
  expect(document.querySelector("svg.office-walkers")!.querySelectorAll("pattern").length).toBe(0);
});
