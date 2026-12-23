import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "./overview/test-state";
import { TitlebarHost, openSectionsMenu, pickSection } from "./overview/test-menu";
/** Every render goes through a stand-in titlebar so the sections reach a "..." menu. */
const render = (ui: ReactElement, options?: Parameters<typeof rtlRender>[1]) => rtlRender(ui, { wrapper: TitlebarHost, ...options });
const store = vi.hoisted(() => ({ readMailPreview: vi.fn(), loadScoutState: vi.fn(), saveItems: vi.fn(async (_f: unknown) => {}), saveBuckets: vi.fn(async (_f: unknown) => {}), saveChecks: vi.fn(async (_f: unknown) => {}), saveSourcePrefs: vi.fn(async (_s: unknown) => {}) }));
vi.mock("./store", () => store);
const history = vi.hoisted(() => ({ collect: vi.fn<(...a: unknown[]) => Promise<unknown>>(async () => ({ signals: [], sources: [], errors: [] })) }));
vi.mock("./suggest/history", async importOriginal => ({ ...(await importOriginal<typeof import("./suggest/history")>()), collectHistorySignals: history.collect }));
// Host calls: off by default (browser). Tests that need the host turn `on` and answer `invoke` per command.
const tauri = vi.hoisted(() => ({ on: false, invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => undefined) }));
vi.mock("@tauri-apps/api/core", async importOriginal => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), isTauri: () => tauri.on, invoke: tauri.invoke }));
// The real pane needs the host; the discovery engine renders nothing here.
vi.mock("../scout-inbox/SourcesPane", () => ({ SourcesPane: () => null }));
import { fixtureState, FIXTURE_NOW } from "./fixture";
import { ScoutApp, type ScoutAppProps } from "./ScoutApp";
vi.mock("./mail/MailThread", () => ({ MailThread: (p: { account: string; threadId?: string; messageId?: string }) => <div data-testid="raw-mail">{p.account}|{p.threadId}|{p.messageId}</div> }));
vi.mock("./item/ItemThreadPanel", () => ({
  ItemThreadPanel: (p: { item: { id: string; title: string }; onDecision: (id: string, a: string) => void; onNavigate: (id: string) => void; onBucketResult?: (r: unknown) => void }) => (
    <div data-testid="real-panel">panel {p.item.title}
      <button type="button" onClick={() => p.onBucketResult?.({ text: "Added to Newsletters · Archived", proposal: { id: "prop-atb" } })}>fake add result</button>
      <button type="button" onClick={() => p.onNavigate("i2")}>fake advance</button>
      <button type="button" onClick={() => p.onDecision(p.item.id, "suggest_automation")}>fake suggest automation</button>
    </div>
  ),
}));

beforeEach(() => { localStorage.clear(); vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); cleanup(); tauri.on = false; tauri.invoke.mockReset(); store.loadScoutState.mockReset(); store.saveItems.mockClear(); store.saveBuckets.mockClear(); store.saveChecks.mockClear(); store.saveSourcePrefs.mockClear(); });

/** i1 is unprocessed in the shared test state (so it sits in the Inflow check); this makes it a processed tile item. */
const processedI1 = () => { const s = makeTestState(); s.items.items = s.items.items.map(i => (i.id === "i1" ? { ...i, status: "needs_review" as const } : i)); return s; };

describe("ScoutApp", () => {
  const MODEL_LABELS = ["Scout model (OpenRouter)", "Bucket classifier model", "Local bucket suggestion model"];

  it("the Buckets page in the normal Scout window has no model or key controls", () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} initialView={{ kind: "rules" }} />);
    expect(screen.getByTestId("rules-page")).toBeTruthy();
    for (const label of MODEL_LABELS) { expect(screen.queryByLabelText(label)).toBeNull(); expect(screen.queryByText(label)).toBeNull(); }
    expect(screen.queryByLabelText("OpenRouter API key")).toBeNull();
    expect(screen.queryByRole("button", { name: "Models" })).toBeNull();
  });

  it("settings-only Scout: no inner tab strip and no Buckets; settingsSection picks Sources or Models", async () => {
    const first = render(<ScoutApp state={makeTestState()} now={TEST_NOW} settingsOnly />);
    // Default section is Sources, without its "Run inflow now" button (the main app has it).
    expect(screen.getByTestId("sources-tab")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run inflow now" })).toBeNull();
    expect(screen.queryByRole("banner", { name: "Scout settings" })).toBeNull();
    for (const name of ["Sources", "Buckets", "Models"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByTestId("rules-page")).toBeNull();
    expect(screen.queryByTestId("scout-topbar")).toBeNull();
    first.unmount();
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} settingsOnly settingsSection="models" />);
    expect(screen.queryByTestId("sources-tab")).toBeNull();
    expect(screen.queryByTestId("rules-page")).toBeNull();
    for (const name of ["Sources", "Buckets", "Models"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.getByText("Scout model (OpenRouter)")).toBeTruthy();
    expect(screen.getByLabelText("Bucket classifier model")).toBeTruthy();
    expect(screen.getByLabelText("Local bucket suggestion model")).toBeTruthy();
  });

  it("settings-only Scout keeps the Open Scout workspace button", () => {
    const open = vi.fn();
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} settingsOnly settingsSection="models" onOpenWorkspace={open} />);
    fireEvent.click(screen.getByRole("button", { name: "Open Scout workspace" }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("keeps one header across Overview, Buckets and Sources; only the content changes and the current tab is marked", () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    const current = () => Array.from(screen.getByTestId("scout-topbar").querySelectorAll('[aria-current="page"]')).map(e => e.getAttribute("data-testid"));
    /** The current section lives in the "..." menu now: the menu item marked aria-current. */
    const currentSection = () => { openSectionsMenu(); const id = document.querySelector('[role="menuitem"][aria-current="page"]')?.getAttribute("data-testid") ?? null; fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); return id; };
    expect(screen.getByTestId("overview")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Scout settings" })).toBeNull();
    expect(current()).toEqual(["open-overview"]);
    const bar = screen.getByTestId("scout-topbar");
    pickSection("open-sources");
    expect(screen.getByTestId("sources-tab")).toBeTruthy();
    expect(screen.queryByTestId("overview")).toBeNull();
    expect(screen.getByTestId("scout-topbar")).toBeTruthy();
    expect(current()).toEqual([]);
    expect(currentSection()).toBe("open-sources");
    expect(screen.queryByRole("button", { name: "Back to Scout overview" })).toBeNull();
    expect(within(screen.getByTestId("scout-topbar")).getByTestId("open-inflow")).toBeTruthy();
    pickSection("open-sources"); // already current: harmless
    expect(screen.getByTestId("sources-tab")).toBeTruthy();
    pickSection("open-buckets");
    expect(screen.getByTestId("rules-page")).toBeTruthy();
    expect(current()).toEqual([]);
    expect(currentSection()).toBe("open-buckets");
    fireEvent.click(screen.getByTestId("rule-row-" + (screen.getAllByTestId(/^rule-row-/).at(-1)!.getAttribute("data-testid")!.slice(9))));
    pickSection("open-buckets"); // keeps the selected bucket
    expect(screen.getByTestId("rules-page")).toBeTruthy();
    fireEvent.click(screen.getByTestId("open-overview"));
    expect(screen.getByTestId("overview")).toBeTruthy();
    expect(current()).toEqual(["open-overview"]);
    expect(bar.isConnected).toBe(true);
  });

  it("the top bar has Inflow | Feed | Overview and the chat button; the sections are the first group of the \"...\" menu, with counts and no Suggestions", () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} sessions={[]} />);
    const bar = within(screen.getByTestId("scout-topbar"));
    expect(bar.getByRole("button", { name: "Scout chat" })).toBeTruthy();
    expect(bar.getByTestId("open-inflow")).toBeTruthy();
    expect(bar.queryByTestId("open-buckets")).toBeNull(); // no pills, and no standalone Sections dropdown
    expect(screen.queryByTestId("sections-menu")).toBeNull();
    expect(screen.queryByText("Sections")).toBeNull();
    expect(within(bar.getByRole("group", { name: "Scout views" })).getAllByRole("button").map(e => e.textContent)).toEqual(["Inflow3", "Feed", "Overview"]);
    openSectionsMenu();
    const labels = screen.getAllByRole("menuitem").map(e => e.textContent);
    expect(labels).toEqual(["Buckets2", "Sources5", "Activity", "Automation threads0"]);
    expect(screen.queryByTestId("suggestions-toggle")).toBeNull();
  });

  it("Activity opens from the menu, is marked as the current section, and Overview takes you back", async () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    pickSection("open-activity");
    expect(screen.getByTestId("activity-view")).toBeTruthy();
    openSectionsMenu();
    expect(screen.getByTestId("open-activity").getAttribute("aria-current")).toBe("page");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.getByTestId("open-overview").getAttribute("aria-current")).toBeNull();
    // Outside the app the host cannot answer: the page says so instead of listing nothing.
    expect((await screen.findAllByTestId("activity-load-error")).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("activity-empty")).toBeNull();
    fireEvent.click(screen.getByTestId("open-overview"));
    expect(screen.getByTestId("overview")).toBeTruthy();
  });

  it("Feed opens from the view switcher; a post whose item is in the inbox opens the item panel, an archived one opens the raw Gmail thread", () => {
    render(<ScoutApp state={fixtureState()} now={FIXTURE_NOW} />);
    fireEvent.click(screen.getByTestId("open-feed"));
    expect(screen.getByTestId("feed-view")).toBeTruthy();
    expect(screen.getByTestId("open-feed").getAttribute("aria-current")).toBe("page");
    expect(screen.getByTestId("open-overview").getAttribute("aria-current")).toBeNull();
    openSectionsMenu();
    expect(document.querySelector('[role="menuitem"][aria-current="page"]')).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(screen.getByTestId("feed-post-feed-1"));
    expect(screen.getByTestId("raw-mail").textContent).toBe("denis@livecase.example|thread-1|msg-1");
    expect(screen.queryByTestId("real-panel")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close email" }));
    expect(screen.queryByTestId("raw-mail")).toBeNull();
    fireEvent.click(screen.getByTestId("feed-post-feed-3")); // itemId tc-3 is a sample inbox item
    expect(screen.getByTestId("real-panel")).toBeTruthy();
    expect(screen.queryByTestId("raw-mail")).toBeNull();
  });

  it("Suggestions is a button inside the Inflow page that opens the suggestions panel, with a way back; it is not a section", () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    expect(screen.queryByTestId("suggestions-row")).toBeNull();
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(screen.getByTestId("inflow-inbox")).toBeTruthy();
    const btn = screen.getByTestId("open-suggestions");
    expect(screen.getByTestId("suggestions-count").textContent).toBe("1");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(btn);
    expect(screen.getByTestId("suggestions-row")).toBeTruthy();
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByTestId("suggestions-back"));
    expect(screen.queryByTestId("suggestions-row")).toBeNull();
    expect(screen.getByTestId("inflow-inbox")).toBeTruthy();
  });

  it("a stale initial view of the removed Suggestions section lands on the Inflow with the panel open, never on a blank page", () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} initialView={{ kind: "suggestions" } as never} />);
    expect(screen.getByTestId("inflow-inbox")).toBeTruthy();
    expect(screen.getByTestId("suggestions-row")).toBeTruthy();
  });

  it("the Inflow segment is the only inflow entry and opens the inbox view; a stale classic view kind lands on it too", () => {
    const { unmount } = render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    expect(screen.getAllByRole("button", { name: /^Inflow/ })).toHaveLength(1);
    expect(screen.queryByTestId("open-inflow-inbox")).toBeNull();
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(screen.getByTestId("inflow-view")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Pipeline" })).toBeTruthy();
    unmount();
    for (const kind of ["inflow", "inflow_opening"]) {
      render(<ScoutApp state={makeTestState()} now={TEST_NOW} initialView={{ kind } as never} />);
      expect(screen.getByTestId("inflow-view")).toBeTruthy();
      cleanup();
    }
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} initialView={{ kind: "nonsense" } as never} />);
    expect(screen.getByTestId("overview")).toBeTruthy();
  });

  it("Overview is overview only; the Inflow segment swaps in the inbox view and the top bar stays, Overview switches back", () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    expect(screen.queryByText(/Baby monitor/)).toBeNull();
    expect(screen.queryByText(/Handled for you/)).toBeNull();
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(screen.queryByTestId("overview")).toBeNull();
    expect(screen.getByTestId("scout-topbar")).toBeTruthy();
    expect(screen.getByTestId("open-inflow").getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("button", { name: "← Overview" })).toBeNull();
    fireEvent.click(screen.getByTestId("open-overview"));
    expect(screen.getByTestId("overview")).toBeTruthy();
    expect(screen.queryByTestId("inflow-view")).toBeNull();
  });

  it("checking a task marks the item done and persists it", async () => {
    const s = makeTestState();
    s.items.items = s.items.items.map(i => (i.id === "i7" ? { ...i, status: "waiting" as const, lane: "focus" as const } : i));
    render(<ScoutApp state={s} now={TEST_NOW} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Mark Renew the domain done" }));
    await waitFor(() => expect(store.saveItems).toHaveBeenCalled());
    const saved = store.saveItems.mock.calls.at(-1)![0] as { items: { id: string; status: string; data: { done?: boolean } }[] };
    expect(saved.items.find(i => i.id === "i7")).toMatchObject({ status: "done", data: { done: true } });
  });

  describe("with the host", () => {
    const autoRow = (bucket_id: string) => ({ bucket_id, name: bucket_id, mode: "draft", revision: null, current_revision: "rev-9", enforcement: null, paused: false, warnings: [], account: null, project: null, open_issues: 0, pending_proposals: 0 });
    const host = (over: Record<string, (args?: Record<string, unknown>) => unknown> = {}) => {
      tauri.on = true;
      tauri.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
        if (over[cmd]) return over[cmd]!(args);
        if (cmd === "scout_auto_state") return { buckets: [] };
        if (cmd === "scout_auto_proposals") return { proposals: [] };
        throw new Error(`unexpected host command ${cmd}`);
      });
    };
    const withSuggestion = () => {
      const s = makeTestState();
      s.buckets.buckets.push({ ...s.buckets.buckets[1]!, id: "sug-nl", name: "Newsletters", code: "NL", enabled: false, suggested: true,
        sourceIds: [], steps: [{ id: "a", kind: "unsubscribe", label: "Unsubscribe" }, { id: "b", kind: "archive", label: "Archive it" }],
        suggestion: { pattern: "Newsletters", summary: "Bulk mail", matchedItemIds: [], detectedAt: "2026-11-16T08:00:00Z", windowDays: 7, status: "pending" } });
      return s;
    };

    it("Create bucket accepts, saves, then activates Training with the host's current revision", async () => {
      host({
        scout_auto_state: () => ({ buckets: [autoRow("sug-nl")] }),
        scout_auto_activate: a => ({ bucket_id: a!.bucketId, revision: a!.revision, mode: a!.mode }),
      });
      render(<ScoutApp state={withSuggestion()} now={TEST_NOW} />);
      fireEvent.click(screen.getByTestId("open-inflow"));
      fireEvent.click(screen.getByTestId("open-suggestions"));
      fireEvent.click(within(screen.getByTestId("suggested-sug-nl")).getByRole("button", { name: "Create bucket" }));
      expect(await screen.findByText("Newsletters bucket created · baby monitor is on")).toBeTruthy();
      const saved = store.saveBuckets.mock.calls[0]![0] as { buckets: { id: string; enabled: boolean; suggested: boolean; suggestion?: { status: string } }[] };
      expect(saved.buckets.find(b => b.id === "sug-nl")).toMatchObject({ enabled: true, suggested: false, suggestion: { status: "approved" } });
      expect(tauri.invoke).toHaveBeenCalledWith("scout_auto_activate", { bucketId: "sug-nl", mode: "training", revision: "rev-9" });
      expect(screen.queryByTestId("suggested-sug-nl")).toBeNull();
    });

    it("Create bucket passes the account (no project) and gives the bucket ONE account (the first Gmail source)", async () => {
      host({ scout_auto_state: () => ({ buckets: [autoRow("sug-nl")] }), scout_auto_activate: a => ({ bucket_id: a!.bucketId, revision: a!.revision, mode: a!.mode }) });
      const s = withSuggestion();
      s.items.sources = [{ ...s.items.sources[0]!, id: "gmail-own", kind: "gmail", serviceId: undefined }, { ...s.items.sources[0]!, id: "svc-ca_1", kind: "gmail", serviceId: "ca_1" }];
      render(<ScoutApp state={s} now={TEST_NOW} accounts={[{ id: "acct-1", name: "Claude", provider: "claude" }]} />);
      fireEvent.click(screen.getByTestId("open-inflow"));
      fireEvent.click(screen.getByTestId("open-suggestions"));
      fireEvent.click(within(screen.getByTestId("suggested-sug-nl")).getByRole("button", { name: "Create bucket" }));
      expect(await screen.findByText("Newsletters bucket created · baby monitor is on")).toBeTruthy();
      expect(tauri.invoke).toHaveBeenCalledWith("scout_auto_activate", { bucketId: "sug-nl", mode: "training", revision: "rev-9", account: "acct-1", project: undefined });
      const saved = store.saveBuckets.mock.calls[0]![0] as { buckets: { id: string; sourceIds: string[] }[] };
      expect(saved.buckets.find(b => b.id === "sug-nl")!.sourceIds).toEqual(["gmail-own"]);
    });

    it("a host refusal to start Training is toasted and the bucket stays enabled", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      host({ scout_auto_state: () => ({ buckets: [autoRow("sug-nl")] }), scout_auto_activate: () => { throw new Error("Bucket has no sources"); } });
      render(<ScoutApp state={withSuggestion()} now={TEST_NOW} />);
      fireEvent.click(screen.getByTestId("open-inflow"));
      fireEvent.click(screen.getByTestId("open-suggestions"));
      fireEvent.click(within(screen.getByTestId("suggested-sug-nl")).getByRole("button", { name: "Create bucket" }));
      expect(await screen.findByText("Newsletters bucket created, baby monitor not started")).toBeTruthy();
      expect(screen.getByText("Bucket has no sources")).toBeTruthy();
      const saved = store.saveBuckets.mock.calls[0]![0] as { buckets: { id: string; enabled: boolean }[] };
      expect(saved.buckets.find(b => b.id === "sug-nl")!.enabled).toBe(true);
      vi.mocked(console.error).mockRestore();
    });

    it("Undo on an overview line calls scout_auto_undo with the proposalId, toasts and reloads from disk", async () => {
      const s = makeTestState();
      s.items.items = s.items.items.map(i => (i.id === "i5" ? { ...i, proposalId: "prop-i5" } : i));
      store.loadScoutState.mockResolvedValue(s);
      host({ scout_auto_undo: a => ({ proposal: { id: a!.proposalId, item_id: "i5", actions: [{ step_id: "s1", kind: "archive" }], results: [], state: "undone", created_at: 0 }, undone: ["s1"], irreversible: [] }) });
      render(<ScoutApp now={TEST_NOW} />);
      fireEvent.click((await screen.findAllByRole("button", { name: "Undo Logged 3 login issues" }))[0]!);
      expect(await screen.findByText("Restored to inbox")).toBeTruthy();
      expect(tauri.invoke).toHaveBeenCalledWith("scout_auto_undo", { proposalId: "prop-i5" });
      await waitFor(() => expect(store.loadScoutState).toHaveBeenCalledTimes(2));
    });

    it("Add to bucket: the Undo toast lives in ScoutApp, survives advancing to the next email and calls scout_auto_undo", async () => {
      const s = makeTestState();
      store.loadScoutState.mockResolvedValue(s);
      host({ scout_auto_undo: a => ({ proposal: { id: a!.proposalId, item_id: "i1", actions: [], results: [], state: "undone", created_at: 0 }, undone: ["s1"], irreversible: [] }) });
      render(<ScoutApp now={TEST_NOW} />);
      fireEvent.click((await screen.findAllByTestId(/^item-/))[0]!);
      fireEvent.click(await screen.findByRole("button", { name: "fake add result" }));
      expect(await screen.findByText("Added to Newsletters · Archived")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "fake advance" })); // panel remounts on the next email
      expect(screen.getByText("Added to Newsletters · Archived")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(await screen.findByText("Restored to inbox")).toBeTruthy();
      expect(tauri.invoke).toHaveBeenCalledWith("scout_auto_undo", { proposalId: "prop-atb" });
    });

    it("an Undo the host refuses is toasted with the host's message", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const s = makeTestState();
      s.items.items = s.items.items.map(i => (i.id === "i5" ? { ...i, proposalId: "prop-i5" } : i));
      host({ scout_auto_undo: () => { throw new Error("Gmail refused: HTTP 403"); } });
      render(<ScoutApp state={s} now={TEST_NOW} />);
      fireEvent.click(screen.getAllByRole("button", { name: "Undo Logged 3 login issues" })[0]!);
      expect(await screen.findByText("Could not undo")).toBeTruthy();
      expect(screen.getByText("Gmail refused: HTTP 403")).toBeTruthy();
      vi.mocked(console.error).mockRestore();
    });
  });

  it("opens the item panel slot with context, closes on Esc", () => {
    const render1 = vi.fn((ctx: { itemId: string }) => <div>panel for {ctx.itemId}</div>);
    render(<ScoutApp state={processedI1()} now={TEST_NOW} renderItemPanel={render1} />);
    fireEvent.click(screen.getAllByTestId("item-i1")[0]!);
    expect(screen.getByText("panel for i1")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByText("panel for i1")).toBeNull();
  });

  it("shows nothing when no renderItemPanel is given", () => {
    render(<ScoutApp state={processedI1()} now={TEST_NOW} />);
    fireEvent.click(screen.getAllByTestId("item-i1")[0]!);
    expect(screen.queryByTestId("item-panel-slot")).toBeNull();
  });

  it("shows the sample strip only for sample data", () => {
    const { rerender } = render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    expect(screen.queryByText("Sample data · nothing here is real")).toBeNull();
    rerender(<ScoutApp state={makeTestState({ sample: true })} now={TEST_NOW} />);
    expect(screen.getByText("Sample data · nothing here is real")).toBeTruthy();
  });

  it("loads state from the store when none is given", async () => {
    store.loadScoutState.mockResolvedValue(makeTestState());
    render(<ScoutApp now={TEST_NOW} />);
    await waitFor(() => expect(screen.getByTestId("open-overview").getAttribute("aria-current")).toBe("page"));
  });

  it("shows a loud error strip when loading throws", async () => {
    store.loadScoutState.mockRejectedValue(new Error("scout-inbox.json is not valid JSON"));
    render(<ScoutApp now={TEST_NOW} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("scout-inbox.json is not valid JSON");
  });

  describe("with the fixture", () => {
    const real = () => ({ ...fixtureState(), sample: false });
    const open = (state = real()) => render(<ScoutApp state={state} now={FIXTURE_NOW} />);
    const runInflow = () => fireEvent.click(screen.getByTestId("open-inflow"));
    /** Expands every group, then selects all rows in the first group that still has open ones and approves them. */
    const groupButtons = () => {
      for (const head of screen.queryAllByRole("button", { expanded: false })) if (head.closest("[data-testid^='group-']")) fireEvent.click(head);
      return screen.queryAllByRole("checkbox", { name: "Select all" }).filter(c => !(c as HTMLInputElement).disabled);
    };
    const approveFirstGroup = async () => {
      const box = groupButtons()[0]!;
      const group = box.closest("[data-testid^='group-']") as HTMLElement;
      fireEvent.click(box);
      fireEvent.click(within(group).getByRole("button", { name: /^Approve \(\d+\)$/ }));
      await waitFor(() => expect(within(group).getByTestId("bulk-progress").textContent).toMatch(/^Approved (\d+) of \1$/));
    };

    it("run inflow opens the inbox view on the open check", async () => {
      open();
      runInflow();
      expect(screen.getByTestId("inflow-view")).toBeTruthy();
      expect(screen.getByTestId("inflow-inbox")).toBeTruthy();
      expect(screen.queryByTestId("inflow-check")).toBeNull();
    });

    it("creates a check with pipeline counts when none is open", async () => {
      const s = real();
      s.checks = { version: 1, checks: s.checks.checks.filter(c => c.finishedAt) };
      open(s);
      runInflow();
      await waitFor(() => expect(store.saveChecks).toHaveBeenCalled());
      const saved = store.saveChecks.mock.calls[0]![0] as { checks: { counts: { in: number }; nextCheckAt: number; finishedAt?: number }[] };
      const created = saved.checks.find(c => !c.finishedAt)!;
      expect(created.nextCheckAt).toBe(FIXTURE_NOW + 3 * 3_600_000);
      expect(created.counts.in).toBeGreaterThan(0);
    });

    const firstRow = () => document.querySelector("[data-testid^='inbox-row-']") as HTMLElement;
    const approveButton = (row: HTMLElement) => row.querySelector("button[aria-label^='Approve:']") as HTMLElement;
    const firstActionableRow = () => Array.from(document.querySelectorAll("[data-testid^='inbox-row-']")).find(r => approveButton(r as HTMLElement)) as HTMLElement;

    /** Approving a row without a proposal runs its bucket's steps on the host; this host runs them all. */
    const hostRunsSteps = (state = real()) => {
      tauri.on = true;
      tauri.invoke.mockImplementation(async (cmd: string) => {
        if (cmd === "scout_auto_state") return { buckets: state.buckets.buckets.map(b => ({ bucket_id: b.id, name: b.name, mode: "draft", revision: null, current_revision: "rev-1", enforcement: null, paused: false, warnings: [], account: null, project: null, open_issues: 0, pending_proposals: 0 })) };
        if (cmd === "scout_auto_proposals") return { proposals: [] };
        if (cmd === "scout_auto_run_item") return { proposal: { id: "p-run", state: "executed", results: [] } };
        return undefined;
      });
    };

    it("approve on a row records a decision and saves the inbox and checks", async () => {
      hostRunsSteps();
      open();
      runInflow();
      const row = firstActionableRow();
      fireEvent.click(approveButton(row));
      await waitFor(() => expect(store.saveItems).toHaveBeenCalled());
      await waitFor(() => expect(store.saveChecks).toHaveBeenCalled());
      const saved = store.saveChecks.mock.calls.at(-1)![0] as { checks: { decisions: { action: string }[]; finishedAt?: number }[] };
      expect(saved.checks.find(c => !c.finishedAt)!.decisions).toHaveLength(1);
    });

    it("Finish inflow after a decision shows All clear", async () => {
      open();
      runInflow();
      fireEvent.click(approveButton(firstActionableRow()));
      await waitFor(() => expect(store.saveChecks).toHaveBeenCalled());
      fireEvent.click(screen.getByRole("button", { name: /Finish inflow/ }));
      expect(screen.getByTestId("all-clear").textContent).toContain("All clear.");
    });

    it("opening a row's title opens the item panel", () => {
      open();
      runInflow();
      const row = firstRow();
      fireEvent.click(row.querySelector(".inb-open") ?? row);
      expect(screen.getByTestId("real-panel")).toBeTruthy();
    });

    it("Not this bucket moves the email, saving the inbox and both buckets' examples", async () => {
      open();
      runInflow();
      fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" })); // opens grouped; the per-row bucket chip is in the flat list
      const row = Array.from(document.querySelectorAll("[data-testid^='inbox-row-']")).find(r => r.querySelector("button[aria-label^='Bucket:']:not([aria-label^='Bucket: No bucket'])")) as HTMLElement;
      const rowId = row.getAttribute("data-testid")!.replace("inbox-row-", "");
      const item = fixtureState().items.items.find(i => i.id === rowId)!;
      fireEvent.keyDown(row.querySelector("button[aria-label^='Bucket:']") as HTMLElement, { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "No bucket" }));
      await waitFor(() => expect(store.saveBuckets).toHaveBeenCalled());
      const inbox = store.saveItems.mock.calls.at(-1)![0] as { items: { id: string; ownerBucketId?: string }[] };
      expect(inbox.items.find(i => i.id === rowId)!.ownerBucketId).toBeUndefined();
      const buckets = store.saveBuckets.mock.calls.at(-1)![0] as { buckets: { id: string; examples?: { negative: string[] } }[] };
      expect(buckets.buckets.find(b => b.id === item.ownerBucketId)!.examples!.negative).toContain(rowId);
    });

    it("opening an item from the overview renders the item panel", () => {
      open();
      fireEvent.click(screen.getAllByTestId(/^item-/)[0]!);
      expect(screen.getByTestId("real-panel")).toBeTruthy();
    });

    it("never saves sample data", async () => {
      open(fixtureState());
      runInflow();
      // Only the first group starts expanded: open the rest, then decide them one at a time.
      await approveFirstGroup().catch(() => {}); // sample proposals cannot be approved; the local rows are decided in memory only
      fireEvent.click(screen.getByRole("button", { name: /Finish inflow/ }));
      expect(screen.getByTestId("all-clear")).toBeTruthy();
      expect(store.saveItems).not.toHaveBeenCalled();
      expect(store.saveBuckets).not.toHaveBeenCalled();
      expect(store.saveChecks).not.toHaveBeenCalled();
      expect(store.saveSourcePrefs).not.toHaveBeenCalled();
    });

    it("shows an error strip when saving fails", async () => {
      hostRunsSteps();
      open();
      runInflow();
      // Opening the check already refreshes its counts (one save); the failing save must be the decision's.
      store.saveChecks.mockRejectedValue(new Error("disk full"));
      try {
        fireEvent.click(approveButton(firstActionableRow()));
        await waitFor(() => expect(screen.queryAllByRole("alert").some(a => a.textContent?.includes("disk full"))).toBe(true));
      } finally { store.saveChecks.mockResolvedValue(undefined); }
    });
    it("Suggest automation opens the Rules page on a new bucket prefilled from the item", async () => {
      open();
      runInflow();
      const before = fixtureState().buckets.buckets.length;
      fireEvent.click(firstRow().querySelector(".inb-open") ?? firstRow());
      fireEvent.click(screen.getByRole("button", { name: "fake suggest automation" }));
      expect(screen.getByTestId("rules-page")).toBeTruthy();
      expect((screen.getByLabelText("Bucket name") as HTMLInputElement).value).toMatch(/^From /);
      openSectionsMenu();
      expect(screen.getByTestId("open-buckets").getAttribute("aria-current")).toBe("page");
      await waitFor(() => expect(store.saveBuckets).toHaveBeenCalled());
      const saved = store.saveBuckets.mock.calls.at(-1)![0] as { buckets: { name: string }[] };
      expect(saved.buckets).toHaveLength(before + 1);
    });

    describe("rules", () => {
      const goRules = () => {
        pickSection("open-buckets");
      };
      it("Rules nav shows the page with the first bucket selected", () => {
        open();
        goRules();
        expect(screen.getByTestId("rules-list")).toBeTruthy();
        expect(screen.getByTestId("rules-editor")).toBeTruthy();
      });

      it("selecting a row opens that bucket in the editor", () => {
        open();
        goRules();
        fireEvent.click(screen.getByTestId("rule-row-b-support"));
        expect((screen.getByLabelText("Bucket name") as HTMLInputElement).value).toBe("Support email");
      });

      it("Open bucket from the inflow check lands on the Rules page with it selected", () => {
        open();
        runInflow();
        fireEvent.click(screen.getAllByRole("button", { name: /^Open bucket / })[0]!);
        expect(screen.getByTestId("rules-page")).toBeTruthy();
      });

      it("clicking a bucket name in the inbox view opens it in the side panel as an edit, not the full page", () => {
        open();
        fireEvent.click(screen.getByTestId("open-inflow"));
        fireEvent.click(screen.getAllByRole("button", { name: /^Edit bucket / })[0]!); // grouped by default
        const drawer = screen.getByTestId("create-bucket-drawer");
        expect(drawer.getAttribute("aria-label")).toBe("Edit bucket");
        expect(within(drawer).getByRole("heading", { level: 2 }).textContent).toMatch(/^Edit bucket: /);
        expect(screen.queryByTestId("rules-page")).toBeNull();
      });

      it("New bucket creates and selects one; edits persist through saveBuckets", async () => {
        open();
        goRules();
        fireEvent.click(screen.getByRole("button", { name: "New bucket" }));
        expect((screen.getByLabelText("Bucket name") as HTMLInputElement).value).toBe("New bucket");
        const name = screen.getByLabelText("Bucket name");
        fireEvent.change(name, { target: { value: "Renamed" } });
        fireEvent.blur(name);
        await waitFor(() => {
          const saved = store.saveBuckets.mock.calls.at(-1)![0] as { buckets: { name: string }[] };
          expect(saved.buckets.some(b => b.name === "Renamed")).toBe(true);
        });
      });

      it("Find suggestions reads Gmail history first; a failed source gets a toast naming the account, detection still runs", async () => {
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        history.collect.mockResolvedValue({ signals: [], sources: [{ sourceId: "s1", account: "ok@x.example", ok: true, count: 0 }], errors: [{ sourceId: "s2", account: "work@y.example", status: 403, reason: "HTTP 403 insufficient scope" }] });
        open();
        goRules();
        fireEvent.click(screen.getByRole("button", { name: "Find suggestions" }));
        expect(await screen.findByText("Could not read Gmail history")).toBeTruthy();
        expect(screen.getByText(/work@y\.example: HTTP 403 insufficient scope/)).toBeTruthy();
        expect(history.collect).toHaveBeenCalledTimes(1);
        // Detection ran anyway: the Rules page reports its own result.
        expect(await screen.findByText(/new suggestion|No new patterns/)).toBeTruthy();
        err.mockRestore();
      });

      it("Inflow Find new suggestions launches the Scout agent over no-bucket emails, reloads and toasts the diff", async () => {
        const st = real();
        const onRunTriage = vi.fn(async (_a: string, _p: string) => "th-1");
        const sug = { ...st.buckets.buckets[0]!, id: "sug-new", name: "School digests", enabled: false, suggested: true, suggestion: { pattern: "School digests", summary: "Digests", matchedItemIds: [], detectedAt: "2026-11-16T08:00:00Z", windowDays: 7, status: "pending" as const } };
        store.loadScoutState.mockResolvedValue({ ...st, buckets: { ...st.buckets, buckets: [...st.buckets.buckets, sug] } });
        expect(st.items.items.some(i => i.type === "email" && !i.ownerBucketId)).toBe(true);
        const view = render(<ScoutApp state={st} now={FIXTURE_NOW} accounts={[{ id: "a1", name: "Agent", provider: "claude" }]} onRunTriage={onRunTriage} sessions={[{ id: "th-1", status: "done" }]} />);
        fireEvent.click(screen.getByTestId("open-inflow"));
        fireEvent.click(within(screen.getByTestId("inflow-view")).getByTestId("find-new-suggestions"));
        expect(await screen.findByText("Found 1 new suggestion")).toBeTruthy();
        expect(onRunTriage).toHaveBeenCalledTimes(1);
        expect(onRunTriage.mock.calls[0]![0]).toBe("a1");
        expect(onRunTriage.mock.calls[0]![1]).toContain("freddai_scout_suggest_buckets");
        expect(history.collect).not.toHaveBeenCalled();
        view.unmount();
      });

      it("Inflow Find new suggestions: a failed agent run is an error toast and a named console error", async () => {
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        render(<ScoutApp state={fixtureState()} now={FIXTURE_NOW} accounts={[{ id: "a1", name: "Agent", provider: "claude" }]} onRunTriage={async () => "th-9"} sessions={[{ id: "th-9", status: "failed" }]} />);
        fireEvent.click(screen.getByTestId("open-inflow"));
        fireEvent.click(within(screen.getByTestId("inflow-view")).getByTestId("find-new-suggestions"));
        expect(await screen.findByText("Could not find suggestions")).toBeTruthy();
        expect(screen.getByText(/The Scout agent run failed/)).toBeTruthy();
        expect(err.mock.calls.some(c => String(c[1]).includes("scout.suggest.find_new_failed"))).toBe(true);
        err.mockRestore();
      });

      it("Inflow Find new suggestions without an agent account says so", async () => {
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        render(<ScoutApp state={fixtureState()} now={FIXTURE_NOW} onRunTriage={async () => "t"} />);
        fireEvent.click(screen.getByTestId("open-inflow"));
        fireEvent.click(within(screen.getByTestId("inflow-view")).getByTestId("find-new-suggestions"));
        expect(await screen.findByText(/No agent account is set up/)).toBeTruthy();
        err.mockRestore();
      });

      it("sample data edits stay in memory", () => {
        open(fixtureState());
        goRules();
        fireEvent.click(screen.getByTestId("rule-row-b-support"));
        const name = screen.getByLabelText("Bucket name");
        fireEvent.change(name, { target: { value: "Renamed" } });
        fireEvent.blur(name);
        expect(store.saveBuckets).not.toHaveBeenCalled();
      });
    });
  });
});

describe("ScoutApp: mail sync (scout_sync_now)", () => {
  const SYNCED_AT = new Date(2026, 10, 23, 9, 5).getTime();
  const okResult = (over: Partial<{ sources: { sourceId: string; fetched: number; newItems: number; error?: string }[] }> = {}) => ({
    syncedAt: SYNCED_AT, sources: [{ sourceId: "s-gmail-lc", fetched: 9, newItems: 2 }, { sourceId: "s-cal", fetched: 4, newItems: 1 }], matched: 3, proposed: 2, executed: 1, needsAgent: 0, ...over,
  });
  const syncCalls = () => tauri.invoke.mock.calls.filter(c => c[0] === "scout_sync_now").length;
  const setup = (answer: () => Promise<unknown> = async () => okResult(), props: Partial<React.ComponentProps<typeof ScoutApp>> = {}) => {
    tauri.on = true;
    tauri.invoke.mockImplementation(async (cmd: string) => (cmd === "scout_sync_now" ? answer() : undefined));
    store.loadScoutState.mockResolvedValue(makeTestState());
    const onRunTriage = vi.fn(async () => "th-1");
    const view = render(<ScoutApp state={makeTestState()} now={TEST_NOW} accounts={[{ id: "a1", name: "Agent", provider: "claude" }]} onRunTriage={onRunTriage} {...props} />);
    return { onRunTriage, view };
  };

  it("syncs when Inflow opens: shows Syncing…, then 'Synced HH:MM · N new', and reloads the store; no agent thread starts", async () => {
    let finish!: (v: unknown) => void;
    const { onRunTriage } = setup(() => new Promise(r => { finish = r; }));
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(await screen.findByTestId("inflow-checking")).toBeTruthy();
    expect(screen.getByTestId("inflow-checking").textContent).toBe("Syncing…");
    expect(syncCalls()).toBe(1);
    store.loadScoutState.mockClear();
    await act(async () => { finish(okResult()); });
    await waitFor(() => expect(screen.getByTestId("inflow-checked").textContent).toBe("Synced 09:05 · 3 new"));
    expect(screen.queryByTestId("inflow-checking")).toBeNull();
    expect(store.loadScoutState).toHaveBeenCalled();
    expect(tauri.invoke).toHaveBeenCalledWith("scout_notes_list", expect.anything());
    expect(onRunTriage).not.toHaveBeenCalled();
  });

  it("the Run inflow now button in the Sources tab syncs too", async () => {
    setup();
    pickSection("open-sources");
    fireEvent.click(await screen.findByRole("button", { name: "Run inflow now" }));
    await waitFor(() => expect(syncCalls()).toBe(1));
  });

  it("shows a classifier error in full (no truncation) and a success toast for assigned emails", async () => {
    const long = "OpenRouter: this model needs data collection enabled. Change it at https://openrouter.ai/settings/privacy then retry. ".repeat(3).trim();
    const cl = { model: "typesafe/jev-1.14", considered: 4, assigned: 0, unsure: 0, refused: 0, remaining: 4, error: long };
    setup(async () => okResult({ classifier: cl, errors: [`Bucket classifier: ${long}`] } as never));
    fireEvent.click(screen.getByTestId("open-inflow"));
    const alert = await screen.findByTestId("classifier-error");
    expect(alert.textContent).toContain(long);
    expect(alert.textContent).toBe(`Sorting failed: ${long}. New mail is not being sorted into buckets.`);
    expect(screen.getAllByTestId("classifier-error")).toHaveLength(1);
    expect(screen.getByTestId("inflow-view").contains(alert)).toBe(true);
  });

  it("a classifier that assigned emails says how many", async () => {
    setup(async () => okResult({ classifier: { model: "typesafe/jev-1.14", considered: 3, assigned: 1, unsure: 2, refused: 0, remaining: 0, error: null } } as never));
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(await screen.findByText("Sorted 1 email into buckets")).toBeTruthy();
    expect(screen.queryByTestId("classifier-error")).toBeNull();
  });

  it("the sorted toast mentions emails judged from the preview only", async () => {
    setup(async () => okResult({ classifier: { model: "typesafe/jev-1.14", considered: 3, assigned: 2, unsure: 1, refused: 0, remaining: 0, error: null, snippetOnly: 2 } } as never));
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(await screen.findByText("Sorted 2 emails into buckets (2 judged from the preview only)")).toBeTruthy();
  });

  it("runs only one sync at a time", async () => {
    let finish!: (v: unknown) => void;
    setup(() => new Promise(r => { finish = r; }));
    pickSection("open-sources");
    const runNow = await screen.findByRole("button", { name: "Run inflow now" });
    fireEvent.click(runNow);
    await waitFor(() => expect(syncCalls()).toBe(1));
    fireEvent.click(runNow);
    fireEvent.click(screen.getByTestId("open-inflow"));
    expect(syncCalls()).toBe(1);
    await act(async () => { finish(okResult()); });
    await waitFor(() => expect(syncCalls()).toBe(1));
  });

  it("syncs every 2 minutes while the pane is open and stops when it closes", async () => {
    vi.useFakeTimers();
    const { view } = setup();
    expect(syncCalls()).toBe(0); // opening the Overview alone does not sync
    await act(async () => { await vi.advanceTimersByTimeAsync(119_000); });
    expect(syncCalls()).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(syncCalls()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(syncCalls()).toBe(2);
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
    expect(syncCalls()).toBe(2);
  });

  it("an interval tick while a sync is still running is skipped", async () => {
    vi.useFakeTimers();
    setup(() => new Promise(() => {}));
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 120_000 + 1_000); });
    expect(syncCalls()).toBe(1);
  });

  it("shows a red 'Sync failed for <label>: <error>' with Retry when a source errors, and Retry syncs again", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    const label = makeTestState().items.sources.find(s => s.id === "s-gmail-lc")!.label;
    setup(async () => (++n === 1 ? okResult({ sources: [{ sourceId: "s-gmail-lc", fetched: 0, newItems: 0, error: "token expired" }, { sourceId: "s-cal", fetched: 1, newItems: 1 }] }) : okResult()));
    fireEvent.click(screen.getByTestId("open-inflow"));
    const chip = await screen.findByTestId("inflow-sync-error");
    expect(chip.textContent).toContain(`Sync failed for ${label}: token expired`);
    expect(chip.getAttribute("role")).toBe("alert");
    expect(err.mock.calls.some(c => String(c[1]).includes("source_failed"))).toBe(true);
    fireEvent.click(within(chip).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByTestId("inflow-checked").textContent).toBe("Synced 09:05 · 3 new"));
    expect(syncCalls()).toBe(2);
    err.mockRestore();
  });

  it("a failed command is a visible 'Sync failed' with Retry and a named console error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    setup(async () => { throw "host not reachable"; });
    fireEvent.click(screen.getByTestId("open-inflow"));
    const chip = await screen.findByTestId("inflow-sync-error");
    expect(chip.textContent).toContain("Sync failed: host not reachable");
    expect(within(chip).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(err.mock.calls.some(c => c[0] === "[scout-sync]" && String(c[1]).includes("failed"))).toBe(true);
    err.mockRestore();
  });

  it("opening Inflow calls scout_sync_now", async () => {
    setup();
    fireEvent.click(screen.getByTestId("open-inflow"));
    await waitFor(() => expect(syncCalls()).toBe(1));
  });

  it("never syncs on sample data", () => {
    tauri.on = true;
    render(<ScoutApp state={fixtureState()} now={FIXTURE_NOW} />);
    expect(tauri.invoke.mock.calls.filter(c => c[0] === "scout_sync_now")).toHaveLength(0);
  });
});

describe("ScoutApp: no automatic bucket suggestions", () => {
  it("a sync, opening Inflow and the interval never start a suggestion run; the Rules page has no frequency selector", async () => {
    vi.useFakeTimers();
    history.collect.mockClear();
    tauri.on = true;
    tauri.invoke.mockImplementation(async (cmd: string) => (cmd === "scout_sync_now" ? { syncedAt: TEST_NOW, sources: [], matched: 0, proposed: 0, executed: 0, needsAgent: 0 } : undefined));
    store.loadScoutState.mockResolvedValue(makeTestState());
    const onRunTriage = vi.fn(async () => "th-1");
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} accounts={[{ id: "a1", name: "Agent", provider: "claude" }]} onRunTriage={onRunTriage} />);
    fireEvent.click(screen.getByTestId("open-inflow"));
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * 120_000); });
    fireEvent.click(screen.getByRole("button", { name: /Overview/ }));
    expect(history.collect).not.toHaveBeenCalled();
    expect(onRunTriage).not.toHaveBeenCalled();
    expect(store.saveBuckets).not.toHaveBeenCalled();
    pickSection("open-buckets");
    expect(screen.getByRole("button", { name: "Find suggestions" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Suggestion frequency" })).toBeNull();
    expect(screen.queryByText(/Weekly/)).toBeNull();
  });

  describe("assigning inboxes to Freddai workspaces and projects", () => {
    const fw = [
      { id: "lc", name: "Freddai Work", color: "#111111", projects: ["p-site", "p-bill"] },
      { id: "rs", name: "Freddai Studio", color: "#222222", projects: ["p-bill"] },
    ];
    const fp = [{ id: "p-site", name: "Website" }, { id: "p-bill", name: "Billing" }, { id: "p-side", name: "Side hustle" }];
    const settings = (state = makeTestState(), extra: Partial<ScoutAppProps> = {}) => render(<ScoutApp state={state} now={TEST_NOW} settingsOnly workspaces={fw} projects={fp} {...extra} />);
    /** Links a source to a workspace through that workspace group's "Link source" button. */
    const link = (workspace: string, source: string) => { fireEvent.click(screen.getByRole("button", { name: `Link source to ${workspace}` })); fireEvent.click(screen.getByRole("menuitem", { name: new RegExp(`^${source}`) })); };
    /** Unlinks a source (it moves to Unassigned), then picks its target in the Unassigned row's picker. */
    const pick = (name: string, option: string) => {
      const trash = screen.queryByRole("button", { name: new RegExp(`^Unlink ${name} from`) });
      if (trash) fireEvent.click(trash);
      fireEvent.click(screen.getByRole("combobox", { name: `Workspace for ${name}` })); fireEvent.click(screen.getByRole("option", { name: option }));
    };
    const lastFile = () => store.saveItems.mock.calls.at(-1)![0] as { sources: { id: string; workspaceId?: string; projectId?: string }[]; items: { id: string; sourceId: string; workspaceId: string }[]; workspaces: { id: string; name: string }[]; projects?: unknown };

    it("writes Freddai's workspaces into the inbox file (names refreshed, Scout-only ids kept) without any user action", async () => {
      settings();
      await waitFor(() => expect(store.saveItems).toHaveBeenCalled());
      const ws = lastFile().workspaces;
      expect(ws.find(w => w.id === "lc")!.name).toBe("Freddai Work");
      expect(ws.find(w => w.id === "pa")).toBeTruthy();
    });

    it("props re-created with equal contents on every render (as each host snapshot does) never loop and write the inbox file once, not per render or per tick", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
      const state = makeTestState();
      for (const initialView of [undefined, { kind: "rules" as const }]) {
        store.saveItems.mockClear();
        const ui = () => <ScoutApp state={state} now={TEST_NOW} initialView={initialView} workspaces={clone(fw)} projects={clone(fp)} />;
        const view = render(ui());
        await waitFor(() => expect(store.saveItems).toHaveBeenCalledTimes(1));
        for (let n = 0; n < 25; n++) { view.rerender(ui()); await act(async () => {}); }
        expect(store.saveItems).toHaveBeenCalledTimes(1);
        view.unmount();
      }
      expect(errors.mock.calls.filter(c => String(c[0]).includes("Maximum update depth"))).toEqual([]);
      errors.mockRestore();
    });

    it("the Buckets page's no-active-sources warning opens the Sources page", async () => {
      const s = makeTestState();
      s.items.sources = s.items.sources.map(x => ({ ...x, paused: true }));
      render(<ScoutApp state={s} now={TEST_NOW} initialView={{ kind: "rules", id: s.buckets.buckets[0]!.id }} workspaces={fw} projects={fp} />);
      fireEvent.click(await screen.findByRole("button", { name: "Open Sources" }));
      expect(await screen.findByTestId("sources-tab")).toBeTruthy();
    });

    it("picking a workspace writes the inbox file (inbox and its items in the new workspace) and the source prefs in the same change", async () => {
      settings();
      link("Freddai Studio", "Gmail · LiveCase");
      await waitFor(() => expect(lastFile().sources.find(x => x.id === "s-gmail-lc")!.workspaceId).toBe("rs"));
      const file = lastFile();
      for (const i of file.items.filter(x => x.sourceId === "s-gmail-lc")) expect(i.workspaceId).toBe("rs");
      expect(file.items.find(i => i.sourceId === "s-slack-lc")!.workspaceId).toBe("lc");
      expect("projects" in file).toBe(false);
      await waitFor(() => expect(store.saveSourcePrefs).toHaveBeenCalled());
      const sources = store.saveSourcePrefs.mock.calls.at(-1)![0] as { id: string; workspaceId?: string }[];
      expect(sources.find(x => x.id === "s-gmail-lc")!.workspaceId).toBe("rs");
    });

    it("picking a project persists the Freddai workspace id and project id on the source and in the prefs", async () => {
      settings();
      pick("Gmail · LiveCase", "Billing, project in Freddai Studio");
      await waitFor(() => expect(lastFile().sources.find(x => x.id === "s-gmail-lc")).toMatchObject({ workspaceId: "rs", projectId: "p-bill" }));
      await waitFor(() => expect((store.saveSourcePrefs.mock.calls.at(-1)![0] as { id: string; projectId?: string }[]).find(x => x.id === "s-gmail-lc")!.projectId).toBe("p-bill"));
    });

    it("a source pointing at a Scout-only workspace shows as Not assigned with a note, and a save leaves its id untouched", async () => {
      const s = makeTestState();
      s.items.sources = s.items.sources.map(x => (x.id === "s-gmail-pa" ? { ...x, workspaceId: "pa" } : x));
      settings(s);
      const un = within(await screen.findByTestId("ws-unassigned"));
      expect(un.getByTestId("assignment-stale").textContent).toMatch(/no longer exists/);
      pick("Gmail · LiveCase", "Freddai Studio, whole workspace");
      await waitFor(() => expect(store.saveItems.mock.calls.length).toBeGreaterThan(0));
      await waitFor(() => expect(lastFile().sources.find(x => x.id === "s-gmail-pa")!.workspaceId).toBe("pa"));
      expect(lastFile().workspaces.some(w => w.id === "pa")).toBe(true);
    });

    it("the Overview groups inbox cards under Freddai workspace names, with the project on the card", () => {
      const s = makeTestState();
      s.items.sources = s.items.sources.map(x => (x.id === "s-gmail-lc" ? { ...x, projectId: "p-site" } : x));
      render(<ScoutApp state={s} now={TEST_NOW} workspaces={fw} projects={fp} />);
      const section = screen.getByRole("region", { name: "Workspace Freddai Work" });
      expect(within(section).getByRole("region", { name: "Inbox Gmail · LiveCase" })).toBeTruthy();
      expect(within(section).getByTestId("tile-project").textContent).toBe("Project: Website");
      expect(screen.queryByRole("region", { name: "Workspace LiveCase" })).toBeNull();
      // Parent Association is a Scout-only workspace id: its inbox is Unassigned.
      expect(within(screen.getByRole("region", { name: "Unassigned inboxes" })).getByRole("region", { name: /Parent Association|PA - Board/ })).toBeTruthy();
    });

    it("Assign inboxes goes to the Sources page and focuses the first unassigned inbox's picker", async () => {
      const s = makeTestState();
      render(<ScoutApp state={s} now={TEST_NOW} workspaces={fw} projects={fp} />);
      fireEvent.click(within(screen.getByRole("region", { name: "Unassigned inboxes" })).getByRole("button", { name: "Assign inboxes" }));
      const first = within(await screen.findByTestId("ws-unassigned")).getAllByRole("combobox")[0]!;
      await waitFor(() => expect(document.activeElement).toBe(first));
    });

    it("Manage workspaces calls the host to open Freddai's workspace settings", () => {
      const onManageWorkspaces = vi.fn();
      settings(makeTestState(), { onManageWorkspaces });
      fireEvent.click(screen.getByRole("button", { name: "Manage workspaces" }));
      expect(onManageWorkspaces).toHaveBeenCalledTimes(1);
    });

    it("a failed write is shown, and a later successful write of another file does not hide it", async () => {
      store.saveItems.mockRejectedValue(new Error("disk full"));
      try {
        settings();
        link("Freddai Studio", "Gmail · LiveCase");
        await waitFor(() => expect(screen.queryAllByRole("alert").some(a => a.textContent?.includes("Could not save scout-inbox.json: disk full"))).toBe(true));
        await waitFor(() => expect(store.saveSourcePrefs).toHaveBeenCalled());
        await act(async () => { await Promise.resolve(); });
        expect(screen.queryAllByRole("alert").some(a => a.textContent?.includes("disk full"))).toBe(true);
      } finally { store.saveItems.mockResolvedValue(undefined); }
    });
  });
});

describe("ScoutApp import from the Scout app", () => {
  const importApi = () => ({
    status: vi.fn(async () => ({ scout_app_found: true, scout_app_path: "/x", files: [{ name: "scout-inbox.json", bytes: 10 }], already_imported: false })),
    run: vi.fn(async () => ({ copied: [{ name: "scout-inbox.json", bytes: 10 }], paused_activations: 2, needs_reconnect: [], unresolved: [], migrated: false, connectors: [] })),
  });

  it("offers the import on an empty Scout, and reloads Scout's state after it", async () => {
    const api = importApi();
    store.loadScoutState.mockResolvedValue(makeTestState());
    render(<ScoutApp state={{ ...makeTestState(), inboxMissing: true }} now={TEST_NOW} importApi={api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from Scout" }));
    expect((await screen.findByTestId("scout-import-paused")).textContent).toContain("2 buckets imported paused");
    expect(store.loadScoutState).toHaveBeenCalled();
  });

  it("does not offer it when Scout already has an inbox file, nor in the pane of sample data", async () => {
    const api = importApi();
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} importApi={api} />);
    await waitFor(() => expect(api.status).toHaveBeenCalled());
    expect(screen.queryByTestId("scout-import-card")).toBeNull();
  });

  it("is reachable in Settings > Scout > Sources even when Scout has data", async () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} settingsOnly importApi={importApi()} />);
    expect(await screen.findByTestId("scout-import-card")).toBeTruthy();
  });
});

it("opens Intake on the existing Scout instance and drains only on Finish review", async () => {
  const onIntakeFinish = vi.fn();
  const state = makeTestState();
  const ui = (active: boolean) => <ScoutApp state={state} now={TEST_NOW} intakeActive={active} onIntakeFinish={onIntakeFinish} />;
  const view = render(ui(false));
  view.rerender(ui(true));
  expect(await screen.findByTestId("inflow-inbox")).toBeTruthy();
  expect(onIntakeFinish).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Finish review" }));
  expect(onIntakeFinish).toHaveBeenCalledTimes(1);
  view.rerender(ui(false));
  view.rerender(ui(true));
  expect(await screen.findByTestId("inflow-inbox")).toBeTruthy();
});
