import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dnd = vi.hoisted(() => ({ onDragEnd: undefined as undefined | ((e: unknown) => void) }));
vi.mock("@dnd-kit/core", async orig => {
  const m = await orig<typeof import("@dnd-kit/core")>();
  return { ...m, DndContext: (p: { onDragEnd: (e: unknown) => void; children: React.ReactNode }) => { dnd.onDragEnd = p.onDragEnd; return <>{p.children}</>; } };
});
vi.mock("./ExamplesColumn", () => ({ ExamplesColumn: () => null }));
vi.mock("./RulesChat", () => ({ RulesChat: () => null }));
vi.mock("./SkillStepPanel", () => ({ SkillStepPanel: () => <div data-testid="skill-panel" /> }));

import { fixtureState } from "../fixture";
import type { Bucket, ScoutState } from "../types";
import type { ScoutAuto } from "../buckets/auto-model";
import { RulesPage } from "./RulesPage";
import { deleteBucketFlow } from "./rules-model";
import { useScoutToasts } from "../toasts";

// jsdom lacks these; Radix menus and tooltips measure with ResizeObserver and use pointer-capture / scrollIntoView.
class RO { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal("ResizeObserver", RO);
Object.assign(Element.prototype, { hasPointerCapture: () => false, setPointerCapture: () => {}, releasePointerCapture: () => {}, scrollIntoView: () => {} });

function TestPage(p: Omit<React.ComponentProps<typeof RulesPage>, "notify">) { const { notify, host } = useScoutToasts(); return <><RulesPage {...p} notify={notify} />{host}</>; }

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const withSuggestion = (): ScoutState => {
  const s = fixtureState();
  s.buckets = { ...s.buckets, buckets: s.buckets.buckets.map(b => b.id === "b-events" ? { ...b, suggested: true, suggestion: { pattern: "p", summary: "You get many summit invites.", matchedItemIds: [], detectedAt: "2026-11-16T00:00:00Z", windowDays: 14, status: "pending" as const } } : b.suggested ? { ...b, suggested: false } : b) };
  return s;
};
const mkAuto = (over: Partial<ScoutAuto> = {}): ScoutAuto => ({ loaded: true, buckets: {}, canActivate: true, refresh: async () => {}, activate: vi.fn(async () => ({ ok: true as const, text: "ok" })), pause: vi.fn(async () => ({ ok: true as const, text: "ok" })), ...over });

/** Opens an add menu ("Add source" / "Add step") from its + trigger. */
const openMenu = (name: string) => userEvent.setup().click(screen.getByRole("button", { name }));

const ACCOUNTS = [{ id: "acc-lc", name: "LC", provider: "codex" }];
function setup(state: ScoutState, selectedId: string | undefined, auto?: ScoutAuto) {
  const saved: Bucket[] = [];
  const onSave = vi.fn(async (b: Bucket) => { saved.push(b); return undefined as string | undefined; });
  const ui = (st: ScoutState) => <TestPage state={st} auto={auto} selectedId={selectedId} onSelect={vi.fn()} onNew={vi.fn()} onSave={onSave} accounts={ACCOUNTS} />;
  render(ui(state));
  return { onSave, saved };
}

describe("Rules list", () => {
  it("groups by source with a Suggested group on top", () => {
    const s = withSuggestion();
    setup(s, "b-support");
    expect(screen.getByRole("heading", { name: "Suggested · 1" })).toBeTruthy();
    const sg = screen.getByTestId("group-suggested");
    expect(sg.textContent).toContain("Event & summit invites");
    // The group heading says Suggested; rows carry no repeated tag.
    expect(within(sg).getAllByRole("button").every(b => !/Suggested/.test(b.textContent ?? ""))).toBe(true);
    const lc = s.items.sources.find(x => x.id === s.buckets.buckets.find(b => b.id === "b-support")!.sourceIds[0])!;
    expect(screen.getByRole("heading", { name: lc.label })).toBeTruthy();
    expect(screen.getByTestId(`group-${lc.id}`).textContent).toContain("Support email");
    const groups = screen.getAllByRole("region").map(r => r.getAttribute("aria-label"));
    expect(groups[0]).toBe("Suggested");
  });

  it("shows status from auto state", () => {
    const row = { bucket_id: "b-support", mode: "training", paused: false } as never;
    setup(withSuggestion(), "b-support", mkAuto({ buckets: { "b-support": row } }));
    expect(screen.getByTestId("status-b-support").getAttribute("aria-label")).toBe("Baby monitor");
    expect(screen.getByTestId("status-b-support").getAttribute("data-status")).toBe("training");
  });
});

describe("Approve flow", () => {
  it("saves, activates in training and shows the toast; Undo reverts", async () => {
    const auto = mkAuto();
    const { saved } = setup(withSuggestion(), "b-events", auto);
    expect(screen.getByTestId("suggestion-banner").textContent).toContain("summit invites");
    fireEvent.click(screen.getByRole("button", { name: "Approve bucket" }));
    await waitFor(() => expect(auto.activate).toHaveBeenCalledWith("b-events", "training"));
    expect(saved[0]!.suggested).toBe(false);
    expect(saved[0]!.suggestion?.status).toBe("approved");
    expect(await screen.findByText("Event & summit invites added to your buckets · Baby monitor is on")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(auto.activate).toHaveBeenCalledWith("b-events", "draft"));
  });

  it("a failed save is loud: toast and console error, no activation", async () => {
    const auto = mkAuto();
    const onSave = vi.fn(async () => "disk full");
    render(<TestPage state={withSuggestion()} auto={auto} selectedId="b-events" onSelect={vi.fn()} onNew={vi.fn()} onSave={onSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve bucket" }));
    expect(await screen.findByText("disk full")).toBeTruthy();
    expect(console.error).toHaveBeenCalled();
    expect(auto.activate).not.toHaveBeenCalled();
  });

  it("locks mode controls while pending and Dismiss saves a dismissed suggestion", async () => {
    const { saved } = setup(withSuggestion(), "b-events", mkAuto());
    expect((screen.getByRole("radio", { name: /Baby monitor/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText("Proposed").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(saved[0]?.suggestion?.status).toBe("dismissed"));
  });
});

describe("Steps", () => {
  it("toggles, reorders and removes steps", async () => {
    const s = fixtureState();
    const b = s.buckets.buckets.find(x => x.id === "b-support")!;
    expect(b.steps.length).toBeGreaterThan(2);
    const { saved } = setup(s, "b-support");
    fireEvent.click(screen.getByRole("switch", { name: `Run ${b.steps[0]!.label}` }));
    await waitFor(() => expect(saved.at(-1)!.steps[0]!.enabled).toBe(false));
    dnd.onDragEnd!({ active: { id: b.steps[0]!.id }, over: { id: b.steps[1]!.id } });
    await waitFor(() => expect(saved.at(-1)!.steps[1]!.id).toBe(b.steps[0]!.id));
    fireEvent.click(screen.getAllByRole("button", { name: new RegExp(`^Remove ${b.steps[0]!.label}$`) })[0]!);
    await waitFor(() => expect(saved.at(-1)!.steps.length).toBe(b.steps.length - 1));
  });

  it("adds a step and expands a use_skill step", async () => {
    const s = fixtureState();
    const { saved } = setup(s, "b-support");
    await openMenu("Add step");
    await userEvent.setup().click(await screen.findByRole("menuitem", { name: /Use a skill/ }));
    await waitFor(() => expect(saved.at(-1)!.steps.at(-1)!.kind).toBe("use_skill"));
  });
});

/** The fixture with b-support's inbox cleared, so the editor offers the single-choice picker. */
const unbound = (s = fixtureState()) => { s.buckets.buckets = s.buckets.buckets.map(x => (x.id === "b-support" ? { ...x, sourceIds: [] } : x)); return s; };

describe("Sources", () => {
  it("an existing bucket's inbox is fixed: shown read-only, no checkbox to add or remove one", () => {
    const s = fixtureState();
    const b = s.buckets.buckets.find(x => x.id === "b-support")!;
    const held = s.items.sources.find(x => x.id === b.sourceIds[0])!;
    setup(s, "b-support");
    expect(screen.queryAllByRole("checkbox", { name: held.label })).toHaveLength(0);
    expect(screen.getByTestId("bucket-inbox-line").textContent).toBe(`Inbox: ${held.nickname ?? held.label}`);
  });
  it("a bucket with no inbox picks exactly one; picking another replaces it", async () => {
    const s = unbound();
    const { saved } = setup(s, "b-support");
    const first = s.items.sources.find(x => !x.paused && !x.removed)!;
    await userEvent.setup().click(screen.getByRole("radio", { name: first.label }));
    await waitFor(() => expect(saved.at(-1)!.sourceIds).toEqual([first.id]));
  });
});

describe("Source origins", () => {
  it("shows the origin on every inbox choice of a bucket with no inbox, and on the read-only line of one that has an inbox", () => {
    const s = unbound();
    const free = s.items.sources.filter(x => !x.paused && !x.removed);
    s.items.sources = s.items.sources.map(x => x.id === free[0]!.id ? { ...x, serviceId: "c1", harnessAccount: undefined } : x.id === free[1]!.id ? { ...x, harnessAccount: "acc-lc" } : x);
    setup(s, "b-support");
    expect(screen.getByTestId(`source-${free[0]!.id}`).textContent).toContain("via Composio");
    expect(screen.getByTestId(`source-${free[1]!.id}`).textContent).toContain("via Codex · LC");
    cleanup();
    const t = fixtureState();
    setup(t, "b-support");
    expect(screen.getByTestId("bucket-inbox-origin").textContent).toMatch(/^via /);
  });
  it("offers only active sources to pick; a held inbox that is off or removed says so", () => {
    const s = unbound();
    const [off, gone] = s.items.sources.filter(x => !x.paused && !x.removed);
    s.items.sources = s.items.sources.map(x => x.id === off!.id ? { ...x, paused: true } : x.id === gone!.id ? { ...x, removed: true } : x);
    setup(s, "b-support");
    expect(screen.queryByTestId(`source-${off!.id}`)).toBeNull();
    expect(screen.queryByTestId(`source-${gone!.id}`)).toBeNull();
    cleanup();
    const t = fixtureState();
    const sel = t.buckets.buckets.find(x => x.id === "b-support")!.sourceIds[0]!;
    t.items.sources = t.items.sources.map(x => x.id === sel ? { ...x, paused: true } : x);
    setup(t, "b-support");
    expect(screen.getByTestId("bucket-inbox-line").textContent).toContain("(off)");
    cleanup();
    t.items.sources = t.items.sources.map(x => x.id === sel ? { ...x, removed: true } : x);
    setup(t, "b-support");
    expect(screen.getByTestId("bucket-inbox-line").textContent).toContain("(removed)");
  });
  it("explains when no source is active", () => {
    const s = unbound();
    s.items.sources = s.items.sources.map(x => ({ ...x, paused: true }));
    setup(s, "b-support");
    expect(screen.getByTestId("no-active-sources").textContent).toBe("No active sources. Turn one on in Sources, in Scout's \"…\" menu.");
    // No navigation callback given (the create drawer): the text stays, no dead button.
    expect(screen.queryByTestId("open-sources-from-inboxes")).toBeNull();
  });
  it("the no-active-sources warning has a button that opens the Sources page", () => {
    const s = fixtureState();
    s.items.sources = s.items.sources.map(x => ({ ...x, paused: true }));
    const onOpenSources = vi.fn();
    render(<TestPage state={s} selectedId="b-support" onSelect={vi.fn()} onNew={vi.fn()} onSave={vi.fn(async () => undefined)} accounts={ACCOUNTS} onOpenSources={onOpenSources} />);
    fireEvent.click(screen.getByRole("button", { name: "Open Sources" }));
    expect(onOpenSources).toHaveBeenCalledTimes(1);
  });
});

describe("Find suggestions", () => {
  const NOW = 1_800_000_000_000;
  const mount = (onFind: () => Promise<import("../suggest-settings").SuggestOutcome>, over: Partial<{ lastRunAt: number }> = {}) => {
    render(<TestPage state={fixtureState()} selectedId="b-support" onSelect={vi.fn()} onNew={vi.fn()} onSave={vi.fn(async () => undefined)}
      suggest={{ now: NOW, onFind, ...over }} />);
  };

  it("shows a running state, then 'Found N new suggestions'", async () => {
    let finish!: (v: { kind: "done"; count: number }) => void;
    const onFind = vi.fn(() => new Promise<{ kind: "done"; count: number }>(r => { finish = r; }));
    mount(onFind);
    fireEvent.click(screen.getByRole("button", { name: "Find suggestions" }));
    const busy = await screen.findByRole("button", { name: "Looking…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    finish({ kind: "done", count: 3 });
    expect(await screen.findByText("Found 3 new suggestions")).toBeTruthy();
    expect(onFind).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: "Find suggestions" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says so when nothing was found", async () => {
    mount(async () => ({ kind: "done", count: 0 }));
    fireEvent.click(screen.getByRole("button", { name: "Find suggestions" }));
    expect(await screen.findByText("No new patterns in the last 7 days")).toBeTruthy();
  });

  it("an error is a toast with the reason and a console.error", async () => {
    mount(async () => ({ kind: "error", message: "history unreadable" }));
    fireEvent.click(screen.getByRole("button", { name: "Find suggestions" }));
    expect(await screen.findByText("history unreadable")).toBeTruthy();
    expect(console.error).toHaveBeenCalledWith("scout-rules.suggest_failed", { message: "history unreadable" });
  });

  it("shows last checked as plain text: no frequency selector, no schedule", async () => {
    mount(async () => ({ kind: "done", count: 0 }), { lastRunAt: NOW - 3 * 86_400_000 });
    expect(screen.getByTestId("suggest-last").textContent).toBe("Last checked 3 d ago");
    expect(screen.queryByRole("button", { name: "Suggestion frequency" })).toBeNull();
    expect(screen.queryByText(/Weekly/)).toBeNull();
  });
});

describe("Keep a note updated step", () => {
  const withNote = (detail?: string): ScoutState => {
    const s = fixtureState();
    s.buckets = { ...s.buckets, buckets: s.buckets.buckets.map(b => b.id === "b-support" ? { ...b, steps: [...b.steps, { id: "st-note", kind: "update_note" as const, label: "Keep a note updated", tool: "Scout", detail }] } : b) };
    return s;
  };
  it("shows instructions, title and workspace fields, and warns while the instructions are empty", () => {
    setup(withNote(""), "b-support");
    const f = screen.getByTestId("note-fields-st-note");
    expect(f.querySelector("textarea")).toBeTruthy();
    expect(screen.getByLabelText("Note title")).toBeTruthy();
    expect((screen.getByLabelText("Workspace") as HTMLSelectElement).textContent).toContain("Bucket's workspace");
    expect(screen.queryByLabelText("Project")).toBeNull();
    expect(screen.getByTestId("note-instructions-required").textContent).toBe("Write what to keep and what to drop");
    expect(screen.getByLabelText("Remove Keep a note updated")).toBeTruthy();
  });
  it("saves the instructions on blur and drops the warning when filled", async () => {
    const { onSave } = setup(withNote(""), "b-support");
    const ta = screen.getByLabelText("Instructions");
    fireEvent.change(ta, { target: { value: "Keep athletics" } });
    fireEvent.blur(ta);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls.at(-1)![0]!.steps.find((x: { id: string }) => x.id === "st-note")?.detail).toBe("Keep athletics");
    expect(screen.queryByTestId("note-instructions-required")).toBeNull();
  });
  it("offers the step in Add step", async () => {
    setup(withNote("x"), "b-support");
    await openMenu("Add step");
    expect(await screen.findByRole("menuitem", { name: /Keep a note updated/ })).toBeTruthy();
  });
});

describe("Danger zone", () => {
  const renderDelete = (onDelete: (b: Bucket) => Promise<string | undefined>, onSelect = vi.fn()) => {
    const s = fixtureState();
    const live = s.buckets.buckets.filter(b => !b.suggested && b.suggestion?.status !== "dismissed");
    render(<TestPage state={s} selectedId={live[0].id} onSelect={onSelect} onNew={vi.fn()} onSave={vi.fn(async () => undefined)} onDelete={onDelete} />);
    return { first: live[0], second: live[1], onSelect };
  };
  it("asks to confirm, and Cancel leaves it alone", () => {
    const onDelete = vi.fn(async () => undefined as string | undefined);
    const { first } = renderDelete(onDelete);
    expect(screen.getByText(/Its pending proposals are dropped/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete bucket" }));
    expect(screen.getByText(`Delete ${first.name}? This can't be undone.`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Delete bucket" })).toBeTruthy();
  });
  it("keeps the bucket and shows the error when delete fails", async () => {
    const onDelete = vi.fn(async () => "host said no" as string | undefined);
    const { onSelect } = renderDelete(onDelete);
    fireEvent.click(screen.getByRole("button", { name: "Delete bucket" }));
    fireEvent.click(within(screen.getByTestId("danger-zone")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("host said no")).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByText(/ deleted$/)).toBeNull();
  });
  it("on success selects the next bucket and toasts", async () => {
    const onDelete = vi.fn(async () => undefined as string | undefined);
    const { first, second, onSelect } = renderDelete(onDelete);
    fireEvent.click(screen.getByRole("button", { name: "Delete bucket" }));
    fireEvent.click(within(screen.getByTestId("danger-zone")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith(second.id));
    expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: first.id }));
    expect(await screen.findByText(`${first.name} deleted`)).toBeTruthy();
  });
});

describe("deleteBucketFlow", () => {
  it("calls the host first, then persists", async () => {
    const calls: string[] = [];
    const err = await deleteBucketFlow("b1", async () => { calls.push("host"); }, async () => { calls.push("persist"); return undefined; });
    expect(err).toBeUndefined();
    expect(calls).toEqual(["host", "persist"]);
  });
  it("does not persist when the host fails", async () => {
    const persist = vi.fn(async () => undefined as string | undefined);
    const err = await deleteBucketFlow("b1", async () => { throw new Error("boom"); }, persist);
    expect(err).toContain("boom");
    expect(persist).not.toHaveBeenCalled();
  });
  it("skips the host when unreachable (sample mode)", async () => {
    expect(await deleteBucketFlow("b1", undefined, async () => undefined)).toBeUndefined();
  });
});
