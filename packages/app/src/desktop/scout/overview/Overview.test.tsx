import { act, cleanup, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Overview, SuggestionsRow, resolveDrop } from "./Overview";
import type { Item } from "../types";
import { failedItem, failedProposal, makeTestState, TEST_NOW } from "./test-state";
import { countActiveSources } from "../sources/sources-model";
import { TitlebarHost, openSectionsMenu, pickSection } from "./test-menu";
/** The Overview registers its sections with the titlebar host: render inside a stand-in so the "..." menu exists. */
const render = (ui: ReactElement, options?: Parameters<typeof rtlRender>[1]) => rtlRender(ui, { wrapper: TitlebarHost, ...options });
import { dashboardSections, noteExcerpt, overviewCounts, overviewItems, statusDot, uncheckedItems } from "./overview-model";

const dnd = vi.hoisted(() => ({ props: undefined as undefined | { onDragEnd: (e: unknown) => void } }));
vi.mock("@dnd-kit/core", async () => {
  const actual = await vi.importActual<typeof import("@dnd-kit/core")>("@dnd-kit/core");
  const React = await import("react");
  return { ...actual, DndContext: (p: { onDragEnd: (e: unknown) => void }) => { dnd.props = p; return React.createElement(actual.DndContext, p as never); } };
});

afterEach(() => { cleanup(); localStorage.clear(); });
const setup = (state = makeTestState(), over: Partial<Parameters<typeof Overview>[0]> = {}) => {
  const fns = { onOpenItem: vi.fn(), onOpenInflow: vi.fn(), onSeeWrapUp: vi.fn() };
  render(<Overview state={state} now={TEST_NOW} {...fns} {...over} />);
  return fns;
};

/** The test items i1 / i2 are unprocessed; this marks them as processed (needs_review) so they show on tiles. */
const withProcessed = (s: ReturnType<typeof makeTestState>, ...ids: string[]) => {
  s.items.items = s.items.items.map(i => (ids.includes(i.id) ? { ...i, status: "needs_review" as const } : i));
  return s;
};
const withSource = (s: ReturnType<typeof makeTestState>, id: string, patch: { paused?: boolean; removed?: boolean }) => {
  s.items.sources = s.items.sources.map(x => (x.id === id ? { ...x, ...patch } : x));
  return s;
};

describe("overview model", () => {
  it("counts need-you, focus, backlog and new", () => {
    const c = overviewCounts(overviewItems(makeTestState()));
    // i1/i2/i9 are unprocessed (new / to_check): they live in the Inflow check, not here.
    expect(c).toMatchObject({ needYou: 1, newSinceSync: 1, suggestions: 0 });
    expect(c.focus + c.backlog).toBe(4); // done/handled items are not live work
  });
  it("picks the dot by priority", () => {
    const items = makeTestState().items.items;
    const dot = (id: string) => statusDot(items.find(i => i.id === id)!);
    expect([dot("i1"), dot("i4"), dot("i5"), dot("i3")]).toEqual(["red", "amber", "green", "none"]);
  });
  it("ignores items decided in the open check", () => {
    const s = makeTestState();
    s.checks.checks[0]!.decisions.push({ itemId: "i1", action: "approve", at: TEST_NOW });
    expect(uncheckedItems(s).map(i => i.id)).not.toContain("i1");
  });
});

describe("Overview", () => {
  it("the sections live in the more-actions menu with Buckets and Sources counts and no need-you/focus/backlog chips", () => {
    const s = makeTestState();
    const onOpenBuckets = vi.fn(), onOpenSources = vi.fn();
    render(<Overview state={s} now={TEST_NOW} onOpenItem={() => {}} onOpenInflow={() => {}} onSeeWrapUp={() => {}} onOpenBuckets={onOpenBuckets} onOpenSources={onOpenSources} />);
    expect(screen.queryByLabelText("Counts")).toBeNull();
    const nb = s.buckets.buckets.filter(b => !b.suggested).length, ns = countActiveSources(s.items.sources);
    expect(screen.queryByTestId("open-buckets")).toBeNull(); // inside the menu, not a pill
    openSectionsMenu();
    expect(screen.getByTestId("open-buckets").textContent).toBe(`Buckets${nb}`);
    expect(screen.getByTestId("open-sources").textContent).toBe(`Sources${ns}`);
    fireEvent.click(screen.getByTestId("open-buckets"));
    pickSection("open-sources");
    expect(onOpenBuckets).toHaveBeenCalledTimes(1);
    expect(onOpenSources).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/new since last sync/)).toBeNull();
    expect(screen.queryByText(/new since last sync/)).toBeNull();
  });

  it("has no duplicate 'new since your last look' banner and one Inflow segment (count pill) that opens the inflow view", () => {
    const { onOpenInflow } = setup();
    expect(screen.queryByText(/since your last look/)).toBeNull();
    const open = screen.getByTestId("open-inflow");
    expect(open.textContent).toBe("Inflow3");
    expect(screen.getByTestId("inflow-pill").textContent).toBe("3");
    fireEvent.click(open);
    expect(onOpenInflow).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("run-inflow-now")).toBeNull();
  });

  it("counts pending host proposals passed in as toCheck", () => {
    setup(makeTestState(), { toCheck: 7 });
    expect(screen.getByTestId("inflow-pill").textContent).toBe("7");
  });

  it("is overview only: no back arrow, Baby monitor, Handled for you or inflow sections", () => {
    setup();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.queryByText(/Baby monitor/)).toBeNull();
    expect(screen.queryByText(/Handled for you/)).toBeNull();
    expect(screen.queryByTestId("inflow-check")).toBeNull();
    expect(screen.queryByRole("button", { name: /Show Inflow|Hide Inflow/ })).toBeNull();
  });

  it("offers Inflow when nothing is left, disabled with the reason when there is no account", () => {
    setup(makeTestState({ finished: true }));
    const run = screen.getByTestId("open-inflow");
    expect(run.textContent).toBe("Inflow");
    expect(screen.queryByTestId("inflow-pill")).toBeNull();
    expect(run.hasAttribute("disabled")).toBe(true);
    expect(run.getAttribute("title")).toMatch(/No agent account/);
    cleanup();
    const onRunInflowNow = vi.fn();
    const { onOpenInflow } = setup(makeTestState({ finished: true }), { onRunInflowNow });
    expect(screen.getByTestId("open-inflow").hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(onOpenInflow).toHaveBeenCalledTimes(1);
  });

  it("shows pending suggested buckets with the step chain, Create bucket and Not now (in the suggestions panel)", () => {
    const s = makeTestState();
    s.buckets.buckets.push({ ...s.buckets.buckets[1]!, id: "sug-nl", name: "Promotions", code: "PR", enabled: false, suggested: true,
      steps: [{ id: "a", kind: "unsubscribe", label: "Unsubscribe" }, { id: "b", kind: "archive", label: "Archive it" }],
      suggestion: { pattern: "Promotions", summary: "Bulk mail from 6 senders", matchedItemIds: [], detectedAt: "2026-11-16T08:00:00Z", windowDays: 7, status: "pending" } });
    const onCreateSuggested = vi.fn(), onDismissSuggested = vi.fn();
    rtlRender(<SuggestionsRow state={s} onOpenItem={vi.fn()} onCreateSuggested={onCreateSuggested} onDismissSuggested={onDismissSuggested} />);
    const card = within(screen.getByTestId("suggested-sug-nl"));
    expect(card.getByText("Promotions")).toBeTruthy();
    expect(card.getByText("Bulk mail from 6 senders")).toBeTruthy();
    expect(card.getByText("Unsubscribe → Archive")).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "Create bucket" }));
    expect(onCreateSuggested).toHaveBeenCalledWith("sug-nl");
    fireEvent.click(card.getByRole("button", { name: "Not now" }));
    expect(onDismissSuggested).toHaveBeenCalledWith("sug-nl");
    // A legacy suggestion without `suggestion` (b3) is a chip, not a card.
    expect(screen.queryByTestId("suggested-b3")).toBeNull();
  });

  it("Undo on an auto-run line is a real button calling onUndo with the item's proposalId", () => {
    const s = makeTestState();
    s.items.items = s.items.items.map(i => (i.id === "i5" ? { ...i, proposalId: "prop-i5" } : i));
    const onUndo = vi.fn();
    setup(s, { onUndo });
    fireEvent.click(screen.getAllByRole("button", { name: "Undo Logged 3 login issues" })[0]!);
    expect(onUndo).toHaveBeenCalledWith("prop-i5");
  });

  it("disables Undo with the reason when the run cannot be undone", () => {
    const s = makeTestState();
    s.items.items = s.items.items.map(i => (i.id === "i5" ? { ...i, proposalId: "prop-i5", autoRun: { ...i.autoRun!, undoable: false } } : i));
    setup(s, { onUndo: vi.fn() });
    const undo = screen.getAllByRole("button", { name: "Undo Logged 3 login issues" })[0]!;
    expect(undo.hasAttribute("disabled")).toBe(true);
    expect(undo.getAttribute("title")).toBe("Unsubscribe can't be undone");
  });

  it("puts tasks at the top of their tile with a checkbox that marks them done", () => {
    const onTaskDone = vi.fn();
    const s = makeTestState();
    // A processed todo in the focus lane (a status "new" task would sit in the Inflow check instead).
    s.items.items = s.items.items.map(i => (i.id === "i7" ? { ...i, status: "waiting" as const, lane: "focus" as const } : i));
    setup(s, { onTaskDone });
    const tile = screen.getByRole("region", { name: "Inbox Calendar · Recursive" });
    const tasks = within(tile).getByLabelText("Tasks in Calendar · Recursive");
    expect(within(tasks).getByText("Tasks")).toBeTruthy();
    fireEvent.click(within(tasks).getByRole("checkbox", { name: "Mark Renew the domain done" }));
    expect(onTaskDone).toHaveBeenCalledWith("i7");
  });

  it("shows the cleared banner and wrap-up link when nothing is left", () => {
    const { onSeeWrapUp } = setup(makeTestState({ finished: true }));
    expect(screen.getByTestId("open-inflow")).toBeTruthy();
    expect(screen.getByText(/Inflow cleared at/).parentElement!.textContent).toMatch(/142 in · 133 handled by buckets · 9 checked by you · 0 left · 2 new rules · Next check/);
    fireEvent.click(screen.getByRole("button", { name: "See wrap-up" }));
    expect(onSeeWrapUp).toHaveBeenCalledWith("chk1");
  });

  it("renders every line-3 variant and opens an item on click", () => {
    const { onOpenItem } = setup(withProcessed(makeTestState(), "i1"));
    expect(screen.getAllByText("Can draft a reply · 86%").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Auto-ran: logged 3 issues · 95%").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Undo").length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByTestId("item-i1")[0]!);
    expect(onOpenItem).toHaveBeenCalledWith({ itemId: "i1" });
  });

  it("puts focus items before backlog and greys backlog", () => {
    const s = withProcessed(makeTestState(), "i1");
    s.items.items = s.items.items.map(i => (i.id === "i2" ? { ...i, status: "waiting" as const } : i));
    setup(s);
    const tile = screen.getByRole("region", { name: "Inbox Gmail · LiveCase" });
    const ids = within(tile).getAllByTestId(/^item-/).map(e => [e.getAttribute("data-testid"), e.getAttribute("data-lane")]);
    expect(ids).toEqual([["item-i1", "focus"], ["item-i3", "backlog"]]);
    // i2 belongs to the Slack inbox, so it sits in that inbox's tile.
    expect(within(screen.getByRole("region", { name: "Inbox Slack · LiveCase" })).getByTestId("item-i2")).toBeTruthy();
  });

  it("has no collapse controls and shows every non-empty workspace, like the Dashboard", () => {
    setup();
    expect(screen.queryByText(/collapsed/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Collapse|Expand/ })).toBeNull();
    expect(screen.getByRole("region", { name: "Workspace Parent Association" })).toBeTruthy();
  });

  it("puts the count pill inline after the label, not absolutely positioned or aligned to the top", () => {
    setup();
    const pill = screen.getByTestId("inflow-pill");
    expect(pill.parentElement).toBe(screen.getByTestId("open-inflow"));
    expect(pill.className).toBe("sov-inflow-count");
    const css = readFileSync(resolve(__dirname, "overview.css"), "utf8");
    const rule = css.split("\n").find(l => l.startsWith(".sov-inflow-count"))!;
    expect(rule).not.toMatch(/position:\s*absolute|align-self|margin-left/);
    expect(rule).toMatch(/display: inline-flex; align-items: center/);
    expect(css.split("\n").filter(l => /^\.sov-pill \{/.test(l)).join("")).not.toMatch(/inflow/);
  });
  it("keeps new and to_check items off the tiles, chips and pinned; shows processed items", () => {
    setup();
    expect(screen.queryByTestId("item-i1")).toBeNull(); // to_check
    expect(screen.queryByTestId("item-i2")).toBeNull(); // new
    expect(screen.queryByTestId("item-i9")).toBeNull(); // to_check
    expect(screen.getAllByTestId("item-i3").length).toBeGreaterThan(0); // waiting
    expect(screen.getAllByTestId("item-i6").length).toBeGreaterThan(0); // needs_review
  });

  it("hides items from paused or removed sources and counts them nowhere", () => {
    const s = withSource(withSource(withProcessed(makeTestState(), "i1"), "s-gmail-lc", { paused: true }), "s-github", { removed: true });
    setup(s);
    expect(screen.queryByTestId("item-i1")).toBeNull();
    expect(screen.queryByTestId("item-i3")).toBeNull();
    expect(screen.queryByTestId("item-i4")).toBeNull();
    expect(screen.getAllByTestId("item-i6").length).toBeGreaterThan(0); // calendar source still active
  });

  it("'N to check' counts exactly the Inflow set, and drops paused-source items", () => {
    setup(withSource(makeTestState(), "s-slack-lc", { paused: true }));
    expect(screen.getByTestId("inflow-pill").textContent).toBe("2"); // i2 is on the paused Slack source
  });
});

describe("overview model: visibility", () => {
  it("overviewItems drops unprocessed and paused-source items", () => {
    const ids = (s: ReturnType<typeof makeTestState>) => overviewItems(s).map(i => i.id);
    expect(ids(makeTestState())).toEqual(["i3", "i4", "i5", "i6"]);
    expect(ids(withSource(makeTestState(), "s-github", { paused: true }))).toEqual(["i3", "i6"]);
    expect(ids(withProcessed(makeTestState(), "i1"))).toContain("i1");
  });
  it("uncheckedItems is new + to_check from active sources, undecided", () => {
    expect(uncheckedItems(makeTestState()).map(i => i.id)).toEqual(["i1", "i2", "i9"]);
    expect(uncheckedItems(withSource(makeTestState(), "s-slack-lc", { paused: true })).map(i => i.id)).toEqual(["i1", "i9"]);
  });
  it("shows no Unsorted heading for items without a bucket", () => {
    setup();
    expect(screen.queryByText("Unsorted")).toBeNull();
  });
});

describe("Overview: workspaces and inboxes", () => {
  const names = (s: ReturnType<typeof dashboardSections>) => s.map(g => [g.name, g.tiles.map(t => t.name)]);
  const loose = (over: Partial<Item> = {}): Item => ({ id: "m1", sourceId: "", type: "todo", title: "Call the plumber", workspaceId: "lc", status: "waiting", lane: "focus", receivedAt: TEST_NOW - 1000, followThrough: false, pinned: false, data: { kind: "todo", origin: "manual", done: false }, ...over });

  it("has one section per workspace by order, one tile per non-removed inbox in it, named by nickname, then label", () => {
    const secs = dashboardSections(makeTestState());
    expect(names(secs)).toEqual([
      ["LiveCase", ["Gmail · LiveCase", "Slack · LiveCase", "GitHub · livecase"]],
      ["Recursive Solutions", ["Calendar · Recursive", "Zoom · Recursive"]],
      ["Parent Association", ["PA - Board"]],
    ]);
    expect(secs.every(s => !s.unassigned)).toBe(true);
    const s = makeTestState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-slack-lc" ? { ...x, nickname: "LC - Lucy" } : x.id === "s-github" ? { ...x, removed: true } : x));
    expect(names(dashboardSections(s))[0]).toEqual(["LiveCase", ["Gmail · LiveCase", "LC - Lucy"]]);
  });

  it("falls back to the address when an inbox has no label", () => {
    const s = makeTestState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-slack-lc" ? { ...x, label: "" } : x));
    expect(names(dashboardSections(s))[0]![1]).toContain("livecase.slack.com");
  });

  it("computes each tile's counts and status from the items with that sourceId", () => {
    const tiles = Object.fromEntries(dashboardSections(makeTestState()).flatMap(s => s.tiles).map(t => [t.id, t]));
    expect(tiles["s-github"]).toMatchObject({ focusTotal: 2, backlogTotal: 0, needYou: 0 });
    expect(tiles["s-gmail-lc"]).toMatchObject({ focusTotal: 0, backlogTotal: 1 });
    expect(tiles["s-cal"]).toMatchObject({ needYou: 1, focusTotal: 1 });
    setup();
    const tile = screen.getByRole("region", { name: "Inbox Calendar · Recursive" });
    expect(within(tile).getByTestId("tile-summary").textContent).toBe("1 need you");
    expect(within(screen.getByRole("region", { name: "Inbox GitHub · livecase" })).getByTestId("tile-summary").textContent).toBe("All clear");
  });

  it("shows a paused inbox as paused, with none of its items", () => {
    const secs = dashboardSections(makeTestState());
    const zoom = secs[1]!.tiles.find(t => t.id === "s-zoom")!;
    expect(zoom).toMatchObject({ paused: true, focusTotal: 0, backlogTotal: 0 });
    setup();
    const tile = screen.getByRole("region", { name: "Inbox Zoom · Recursive" });
    expect(within(tile).getByTestId("tile-summary").textContent).toBe("Paused");
    expect(within(tile).getByTestId("tile-paused").textContent).toMatch(/Paused/);
  });

  it("puts inboxes with no workspace (or an unknown one) in a final Unassigned section with a prompt to assign one", () => {
    const s = makeTestState();
    s.items.sources = [...s.items.sources, { id: "s-new", kind: "gmail", account: "new@x.example", label: "Gmail · new@x.example", syncState: "live", paused: false },
      { id: "s-dangling", kind: "gmail", account: "d@x.example", label: "Gmail · d@x.example", workspaceId: "deleted-ws", syncState: "live", paused: false }];
    const secs = dashboardSections(s);
    expect(names(secs).at(-1)).toEqual(["Unassigned", ["Gmail · new@x.example", "Gmail · d@x.example"]]);
    expect(secs.at(-1)!.unassigned).toBe(true);
    const onAssignInboxes = vi.fn();
    setup(s, { onAssignInboxes });
    const section = screen.getByRole("region", { name: "Unassigned inboxes" });
    expect(within(section).getByTestId("unassigned-prompt").textContent).toMatch(/not assigned to a workspace or project yet/);
    fireEvent.click(within(section).getByRole("button", { name: "Assign inboxes" }));
    expect(onAssignInboxes).toHaveBeenCalledTimes(1);
    expect(within(section).getByRole("region", { name: "Inbox Gmail · new@x.example" })).toBeTruthy();
  });

  it("has no Unassigned section when every inbox is in a workspace", () => {
    setup();
    expect(screen.queryByRole("region", { name: "Unassigned inboxes" })).toBeNull();
  });

  it("shows a 'No inbox' tile in a workspace only when items without a source exist there", () => {
    expect(names(dashboardSections(makeTestState())).flat(2)).not.toContain("No inbox");
    const s = makeTestState();
    s.items.items = [...s.items.items, loose(), loose({ id: "m2", title: "Other workspace", workspaceId: "rs" })];
    const secs = dashboardSections(s);
    expect(names(secs)[0]![1]).toEqual(["Gmail · LiveCase", "Slack · LiveCase", "GitHub · livecase", "No inbox"]);
    const noInbox = secs[0]!.tiles.find(t => t.noInbox)!;
    expect(noInbox.focus.map(i => i.id)).toEqual(["m1"]);
    expect(secs[1]!.tiles.at(-1)).toMatchObject({ name: "No inbox", noInbox: true });
    cleanup();
    setup(s);
    expect(within(screen.getByRole("region", { name: "Workspace LiveCase" })).getByRole("region", { name: "Inbox No inbox" })).toBeTruthy();
  });

  it("an item whose source is unknown and workspace is unknown still shows, under Unassigned > No inbox", () => {
    const s = makeTestState();
    s.items.items = [...s.items.items, loose({ workspaceId: "gone" })];
    expect(names(dashboardSections(s)).at(-1)).toEqual(["Unassigned", ["No inbox"]]);
  });

  it("renders workspace headings in the workspace colour and a workspace with no inbox as an empty state", () => {
    const s = makeTestState();
    s.items.workspaces = [...s.items.workspaces, { id: "new", name: "Fresh", color: "#ff0000", order: 9, collapsed: false }];
    setup(s);
    const ws = screen.getByRole("region", { name: "Workspace Fresh" });
    expect((within(ws).getByRole("heading", { level: 3, name: "Fresh" }) as HTMLElement).style.color).toBe("rgb(255, 0, 0)");
    expect(within(ws).getByTestId("workspace-empty").textContent).toMatch(/No inboxes in this workspace yet/);
  });

  it("has no pin, hidden-projects or project wording left", () => {
    setup();
    expect(screen.queryByRole("button", { name: /^(Pin|Unpin) / })).toBeNull();
    openSectionsMenu();
    expect(screen.queryByTestId("toggle-hidden")).toBeNull();
    expect(document.body.textContent).not.toMatch(/project/i);
  });
});

describe("Overview: why an item needs you", () => {
  const withFailed = () => { const s = makeTestState(); s.items.items.push(failedItem); return s; };
  it("shows the failure reason under the title of a failed item", () => {
    setup(withFailed(), { proposalOf: id => (id === failedItem.id ? failedProposal : undefined) });
    const row = screen.getAllByTestId(`item-${failedItem.id}`)[0]!;
    const line = within(row).getByTestId("row-attention");
    expect(line.textContent).toMatch(/^Couldn't finish: Claude Code froze/);
    expect(line.getAttribute("title")).toContain("Freddai terminated it");
  });
  it("reads the reason from the timeline when no proposal is loaded", () => {
    setup(withFailed());
    expect(within(screen.getAllByTestId(`item-${failedItem.id}`)[0]!).getByTestId("row-attention").textContent).toMatch(/^Couldn't finish: Use a skill/);
  });
  it("says so when a needs-you item has no recorded reason, and shows nothing for other items", () => {
    setup();
    expect(within(screen.getByTestId("item-i6")).getByTestId("row-attention").textContent).toBe("Needs your review (no reason recorded)");
    expect(within(screen.getByTestId("item-i4")).queryByTestId("row-attention")).toBeNull();
  });
});

describe("Overview: source list and cards", () => {
  const src = (over: Record<string, unknown>) => ({ id: "x", kind: "gmail", account: "a@x.example", label: "Gmail · a", syncState: "live", paused: false, workspaceId: "lc", ...over }) as ReturnType<typeof makeTestState>["items"]["sources"][number];

  it("shows one tile for a connected source, none for a stale legacy paused row or a removed one", () => {
    const s = makeTestState();
    s.items.sources = [
      src({ id: "ok", serviceId: "composio-gmail", label: "Gmail · ok" }),
      src({ id: "legacy", paused: true, label: "Gmail · legacy" }),
      src({ id: "gone", serviceId: "composio-gmail", removed: true, label: "Gmail · gone" }),
    ];
    const tiles = dashboardSections(s).flatMap(g => g.tiles).filter(t => !t.noInbox);
    expect(tiles.map(t => t.id)).toEqual(["ok"]);
    setup(s);
    expect(screen.queryByRole("region", { name: "Inbox Gmail · legacy" })).toBeNull();
  });

  it("shows only the nickname, never the account line", () => {
    const s = makeTestState();
    s.items.sources = s.items.sources.map(x => x.id === "s-gmail-lc" ? { ...x, nickname: "Lucy" } : x);
    setup(s);
    const tile = screen.getByRole("region", { name: "Inbox Lucy" });
    expect(within(tile).queryByTestId("tile-account")).toBeNull();
    expect(tile.textContent).not.toContain("luc@livecase.example");
  });

  it("has no Talk / Add / Watch buttons on a card header", () => {
    setup();
    expect(screen.queryByRole("button", { name: /^(Talk to|Add to|Watch) / })).toBeNull();
  });

  it("shows the stats row, follow-ups with nudge date, due dates and the all-clear line", () => {
    const s = makeTestState();
    s.items.items = s.items.items.map(i => i.id === "i3" ? { ...i, waiting: { on: "CBAS", what: "invoice reply", nudgeAt: TEST_NOW + 86_400_000 } }
      : i.id === "i7" ? { ...i, status: "waiting" as const, lane: "focus" as const, data: { kind: "todo" as const, origin: "x", done: false, due: TEST_NOW + 2 * 86_400_000 } } : i);
    setup(s);
    const gmail = screen.getByRole("region", { name: "Inbox Gmail · LiveCase" });
    expect(within(gmail).getByTestId("tile-stats").textContent).toBe("0 Need you1 Waiting0 Tasks");
    expect(within(gmail).getByLabelText("Follow-ups in Gmail · LiveCase").textContent).toContain("CBAS: invoice reply");
    expect(within(gmail).getByTestId("followup-nudge").textContent).toMatch(/^nudge /);
    const cal = screen.getByRole("region", { name: "Inbox Calendar · Recursive" });
    expect(within(cal).getByTestId("task-due").textContent).toMatch(/^due /);
    expect(within(screen.getByRole("region", { name: "Inbox PA - Board" })).getByTestId("tile-clear").textContent).toBe("All clear. Nothing needs you.");
  });

  it("shows the summary strip with totals and muted zeros", () => {
    setup();
    const strip = screen.getByTestId("overview-summary");
    expect(within(strip).getByTestId("summary-need").textContent).toBe("1 need you");
    expect(within(strip).getByTestId("summary-notes").textContent).toBe("0 unread notes");
    expect(within(strip).getByTestId("summary-notes").hasAttribute("data-zero")).toBe(true);
  });
});

describe("noteExcerpt", () => {
  it("strips markdown to plain text and truncates", () => {
    expect(noteExcerpt("# Title\n\n- **bold** and `code` with [a link](http://x.y)\n> quote")).toBe("Title bold and code with a link quote");
    expect(noteExcerpt("- [ ] todo item\n1. first")).toBe("todo item first");
    const long = noteExcerpt("word ".repeat(100), 40);
    expect(long.length).toBeLessThanOrEqual(41);
    expect(long.endsWith("…")).toBe(true);
    expect(noteExcerpt("")).toBe("");
  });
});

describe("drag a source card to another workspace", () => {
  it("resolveDrop: moves to another workspace, no-ops on no target, own workspace and Unassigned", () => {
    expect(resolveDrop("s1", "rs", "lc")).toEqual({ sourceId: "s1", workspaceId: "rs" });
    expect(resolveDrop("s1", "rs", "__unassigned__")).toEqual({ sourceId: "s1", workspaceId: "rs" });
    expect(resolveDrop("s1", null, "lc")).toBeNull();
    expect(resolveDrop("s1", undefined, "lc")).toBeNull();
    expect(resolveDrop("s1", "lc", "lc")).toBeNull();
    expect(resolveDrop("s1", "__unassigned__", "lc")).toBeNull();
  });

  it("each source card has a drag handle on its header; the notes tile and the workspace body do not", () => {
    setup();
    const handle = screen.getByTestId("drag-handle-s-gmail-lc");
    expect(handle.tagName).toBe("HEADER");
    expect(within(screen.getByTestId("tile-s-gmail-lc")).getByTestId("drag-handle-s-gmail-lc")).toBe(handle);
    expect(document.querySelectorAll("[data-testid^='drag-handle-']").length).toBe(document.querySelectorAll("[data-testid^='tile-s-']").length);
  });

  it("the Unassigned prompt is one sentence plus an Assign inboxes button (it falls back to onOpenSources)", () => {
    const s = makeTestState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-github" ? { ...x, workspaceId: undefined } : x));
    const onOpenSources = vi.fn();
    setup(s, { onOpenSources });
    expect(screen.getByTestId("unassigned-prompt").textContent).toBe("These inboxes are not assigned to a workspace or project yet. Assign inboxes");
    fireEvent.click(screen.getByRole("button", { name: "Assign inboxes" }));
    expect(onOpenSources).toHaveBeenCalledTimes(1);
  });

  it("names the Freddai project on an inbox card, and files an inbox of a project with no workspace under Other projects", () => {
    const s = makeTestState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-github" ? { ...x, projectId: "p-site" } : x.id === "s-slack-lc" ? { ...x, workspaceId: undefined, projectId: "p-side" } : x));
    const projects = [{ id: "p-site", name: "Website", workspaceIds: [s.items.sources.find(x => x.id === "s-github")!.workspaceId!] }, { id: "p-side", name: "Side hustle", workspaceIds: [] }];
    const secs = dashboardSections(s, projects);
    expect(secs.find(x => x.noWorkspace)!.tiles.map(t => [t.id, t.projectName])).toEqual([["s-slack-lc", "Side hustle"]]);
    expect(secs.flatMap(x => x.tiles).find(t => t.id === "s-github")!.projectName).toBe("Website");
    setup(s, { projects });
    expect(within(screen.getByRole("region", { name: /Inbox GitHub/ })).getByTestId("tile-project").textContent).toBe("Project: Website");
    expect(screen.getByRole("region", { name: "Inboxes in projects without a workspace" })).toBeTruthy();
  });

  // jsdom has no layout, so dnd-kit's keyboard/pointer sensors cannot find a drop target: drive the DndContext's own onDragEnd.
  const end = (activeId: string, overId: string | null, sectionId: string) => act(() => { dnd.props!.onDragEnd({ active: { id: activeId, data: { current: { sectionId } } }, over: overId ? { id: overId } : null }); });

  it("onDragEnd on another workspace calls onMoveSource(sourceId, workspaceId) once", () => {
    const onMoveSource = vi.fn();
    setup(makeTestState(), { onMoveSource });
    end("s-gmail-lc", "rs", "lc");
    expect(onMoveSource).toHaveBeenCalledExactlyOnceWith("s-gmail-lc", "rs");
  });

  it("onDragEnd on its own workspace, on nothing, or on Unassigned does not call onMoveSource", () => {
    const onMoveSource = vi.fn();
    setup(makeTestState(), { onMoveSource });
    end("s-gmail-lc", "lc", "lc");
    end("s-gmail-lc", null, "lc");
    end("s-gmail-lc", "__unassigned__", "lc");
    expect(onMoveSource).not.toHaveBeenCalled();
    expect(screen.queryByTestId("move-error")).toBeNull();
  });

  it("a throwing or rejecting onMoveSource shows a visible error and a named console error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    setup(makeTestState(), { onMoveSource: () => { throw new Error("disk full"); } });
    end("s-gmail-lc", "rs", "lc");
    expect((await screen.findByTestId("move-error")).textContent).toContain("Could not move this inbox: disk full");
    expect(err.mock.calls.some(c => c[0] === "scout-overview.move_source_failed")).toBe(true);
    cleanup();
    setup(makeTestState(), { onMoveSource: () => Promise.reject(new Error("write failed")) });
    end("s-gmail-lc", "rs", "lc");
    expect((await screen.findByTestId("move-error")).textContent).toContain("write failed");
    err.mockRestore();
  });

  it("without onMoveSource a drop says moving is unavailable instead of doing nothing", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    setup();
    end("s-gmail-lc", "rs", "lc");
    expect(screen.getByTestId("move-error").textContent).toContain("not available");
    err.mockRestore();
  });
});
