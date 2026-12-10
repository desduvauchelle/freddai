import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "../overview/test-state";
import type { ScoutState, Source } from "../types";
import type { SourceHarness } from "../../scout-inbox/types";
import { createFakeConnectorsApi } from "./connectors-client";
import { SourcesTab, type SourcesTabProps, type WorkspaceAction } from "./SourcesTab";
import type { ScoutProject } from "../assignment";
import { reduce } from "../scout-reducer";
import { fixtureState } from "../fixture";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
afterEach(() => { cleanup(); vi.useRealTimers(); });
const noop = () => {};

function Host({ api, openExternal, initial, onNotify }: { api: ReturnType<typeof createFakeConnectorsApi>; openExternal?: (u: string) => void; initial?: ScoutState; onNotify?: (t: { title: string; body: string }) => void }) {
  const base = initial ?? makeTestState();
  const [sources, setSources] = useState<Source[]>(base.items.sources);
  return <SourcesTab state={{ ...base, items: { ...base.items, sources } }} now={TEST_NOW} api={api} onSourcesChange={setSources} onWorkspaceAction={noop} openExternal={openExternal} onNotify={onNotify} accounts={[{ id: "acc", name: "LC", provider: "codex" }]} />;
}
const openAdd = () => { if (!screen.queryByTestId("add-source-dialog")) fireEvent.click(screen.getByRole("button", { name: /Add source/ })); };
const choose = (label: string) => fireEvent.click(within(screen.getByTestId("add-source-dialog")).getByRole("button", { name: label }));
const openService = (label: string) => { openAdd(); choose(label); };
const NEW_ACCOUNT = "Connect a new account with Composio";
const openProvider = () => { openService("Gmail"); if (!screen.queryByLabelText("API key")) fireEvent.click(screen.getByText("Connected services provider")); };
const SVC = { id: "c1", provider: "Composio", toolkit: "gmail", label: "Gmail", account: "a@x.com", status: "active" as const, connectedAt: new Date(TEST_NOW - 3_600_000).toISOString(), lastError: null };
const agent = (id: string, extra: Partial<Source> = {}): Source => ({ id, kind: "gmail", account: `${id}@agent.com`, label: `Gmail · ${id}`, syncState: "live", paused: false, harnessAccount: "acc", ...extra });
const withSources = (sources: Source[]): ScoutState => { const b = makeTestState(); return { ...b, items: { ...b.items, sources } }; };
let lastSources: Source[] = [];
function Spy({ api, initial }: { api: ReturnType<typeof createFakeConnectorsApi>; initial: ScoutState }) {
  const [sources, setSources] = useState<Source[]>(initial.items.sources);
  lastSources = sources;
  return <SourcesTab state={{ ...initial, items: { ...initial.items, sources } }} now={TEST_NOW} api={api} onSourcesChange={setSources} onWorkspaceAction={noop} />;
}
const harness = (extra: Partial<SourceHarness> = {}): SourceHarness => ({
  account: "acc", name: "LC", provider: "codex", status: "discovered",
  identities: [
    { id: "gmail:lc@lc.com", kind: "gmail", address: "lc@lc.com", access: "read", scope: { mode: "auto", workspaces: [] } },
    { id: "gmail:denis@lc.com", kind: "gmail", address: "denis@lc.com", access: "read", scope: { mode: "auto", workspaces: [] } },
    { id: "calendar:lc@lc.com", kind: "calendar", address: "lc@lc.com", access: "read", scope: { mode: "auto", workspaces: [] } },
  ],
  ...extra,
});
function Agents({ api, initial, harnesses = [harness()], onRefreshAgents }: { api: ReturnType<typeof createFakeConnectorsApi>; initial: ScoutState; harnesses?: SourceHarness[]; onRefreshAgents?: () => Promise<void> }) {
  const [sources, setSources] = useState<Source[]>(initial.items.sources);
  lastSources = sources;
  return <SourcesTab state={{ ...initial, items: { ...initial.items, sources } }} now={TEST_NOW} api={api} onSourcesChange={setSources} onWorkspaceAction={noop} harnesses={harnesses} onRefreshAgents={onRefreshAgents} accounts={[{ id: "acc", name: "LC", provider: "codex" }]} />;
}

describe("SourcesTab", () => {
  it("keeps saved sources visible when the provider cannot verify them", async () => {
    const saved = agent("saved", { serviceId: SVC.id, paused: false });
    const api = createFakeConnectorsApi({ configured: true, verified: false, error: "Provider unavailable" });
    render(<Spy api={api} initial={withSources([saved])} />);
    expect((await screen.findByRole("alert")).textContent).toContain("Provider unavailable");
    expect(screen.getByText("Unverified")).toBeTruthy();
    expect(screen.getByText("0 active")).toBeTruthy();
    expect(lastSources).toEqual([saved]);
  });

  it("not configured: the sign-in button is disabled, pill says Not set up, saving a key enables it", async () => {
    const api = createFakeConnectorsApi({ configured: false });
    render(<Host api={api} />);
    openProvider();
    await waitFor(() => expect(screen.getByTestId("provider-pill").textContent).toBe("Not set up"));
    expect((screen.getByRole("button", { name: NEW_ACCOUNT }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Saved keys are stored in the macOS Keychain on your host")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "k-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(screen.getByTestId("provider-pill").textContent).toBe("Connected"));
    expect((screen.getByRole("button", { name: NEW_ACCOUNT }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("add source opens a dialog, nothing is inserted into the page, and choosing a service does not start a sign-in", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    render(<Host api={api} openExternal={() => {}} />);
    expect(screen.queryByTestId("add-source-dialog")).toBeNull();
    openAdd();
    const dialog = screen.getByTestId("add-source-dialog");
    expect(within(dialog).getByText("Choose a service")).toBeTruthy();
    expect(screen.getByTestId("sources-tab").contains(dialog)).toBe(false);
    choose("Gmail");
    expect(within(dialog).getByText("Gmail connections")).toBeTruthy();
    expect(api.calls).not.toContain("connect");
    expect(screen.queryByTestId("connect-waiting")).toBeNull();
  });

  it("connect flow: opens the link, waits, polls every 3s until the service is active, then lists it", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    const opened: string[] = [];
    const notes: { title: string; body: string }[] = [];
    render(<Host api={api} openExternal={u => { opened.push(u); }} onNotify={t => notes.push(t)} />);
    openService("Gmail");
    await waitFor(() => expect((screen.getByRole("button", { name: NEW_ACCOUNT }) as HTMLButtonElement).disabled).toBe(false));
    vi.useFakeTimers({ shouldAdvanceTime: false, toFake: ["setInterval", "clearInterval", "Date"] });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: NEW_ACCOUNT })); });
    await act(async () => { await Promise.resolve(); });
    expect(opened[0]).toMatch(/^https:\/\/connect\.example\/gmail\//);
    expect(screen.getByTestId("connect-waiting").textContent).toContain("sign-in in your browser");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByTestId("connect-waiting")).toBeTruthy();
    api.complete("fake-1");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.queryByTestId("connect-waiting")).toBeNull();
    // The dialog closes, the success toast names the account, and it is a row on the page.
    expect(screen.queryByTestId("add-source-dialog")).toBeNull();
    expect(notes).toEqual([{ title: "Added you@example.com", body: "Scout will now read this inbox." }]);
    expect(screen.getAllByTestId("source-row").some(r => r.textContent?.includes("you@example.com"))).toBe(true);
  });

  it("a sign-in that lands on an already connected account keeps the dialog open with a message and no success toast", async () => {
    const api = createFakeConnectorsApi({ configured: true, services: [SVC] });
    const notes: { title: string; body: string }[] = [];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Host api={api} openExternal={() => {}} onNotify={t => notes.push(t)} />);
    openService("Gmail");
    await waitFor(() => expect((screen.getByRole("button", { name: NEW_ACCOUNT }) as HTMLButtonElement).disabled).toBe(false));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: NEW_ACCOUNT })); });
    await act(async () => { await Promise.resolve(); });
    api.complete("fake-1", "a@x.com");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByTestId("add-source-dialog")).toBeTruthy();
    expect(notes).toEqual([]);
    expect(document.body.textContent).toContain("a@x.com was already connected");
    expect(err).toHaveBeenCalledWith("scout-sources.connect_duplicate", expect.objectContaining({ account: "a@x.com" }));
    err.mockRestore();
  });

  it("cancel stops polling", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    render(<Host api={api} openExternal={() => {}} />);
    openService("Slack");
    await waitFor(() => expect((screen.getByRole("button", { name: NEW_ACCOUNT }) as HTMLButtonElement).disabled).toBe(false));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: NEW_ACCOUNT })); });
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const before = api.calls.filter(c => c === "refresh").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    expect(api.calls.filter(c => c === "refresh").length).toBe(before);
  });

  it("surfaces a failed sign-in and host errors as red alerts with the message", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    render(<Host api={api} openExternal={() => {}} />);
    openService("Gmail");
    await waitFor(() => expect((screen.getByRole("button", { name: NEW_ACCOUNT }) as HTMLButtonElement).disabled).toBe(false));
    api.failNext("connect", "HTTP 401 invalid api key");
    fireEvent.click(screen.getByRole("button", { name: NEW_ACCOUNT }));
    await waitFor(() => expect(document.body.textContent).toContain("HTTP 401 invalid api key"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: NEW_ACCOUNT })); });
    await act(async () => { await Promise.resolve(); });
    api.fail("fake-1", "access denied by user");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(document.body.textContent).toContain("access denied by user");
    expect(screen.queryByTestId("connect-waiting")).toBeNull();
  });

  it("shows a provider error in the dialog, and the empty state when there are no sources", async () => {
    const api = createFakeConnectorsApi({ configured: true, verified: false, error: "key rejected (401)" });
    const base = makeTestState();
    render(<Host api={api} initial={{ ...base, items: { ...base.items, sources: [] } }} />);
    await waitFor(() => expect(screen.getByTestId("sources-empty").textContent).toBe("Add a source to start."));
    openService("Gmail");
    await waitFor(() => expect(screen.getByTestId("provider-pill").textContent).toBe("Error"));
    expect(screen.getAllByRole("alert").some(a => a.textContent === "key rejected (401)")).toBe(true);
  });

  it("pause works and a service Remove asks first, then disconnects and marks it removed", async () => {
    const api = createFakeConnectorsApi({ configured: true, services: [SVC] });
    render(<Spy api={api} initial={withSources([])} />);
    await waitFor(() => expect(screen.getByText("Gmail · a@x.com")).toBeTruthy());
    fireEvent.click(screen.getByRole("switch", { name: "Pause Gmail · a@x.com" }));
    expect(screen.getByRole("switch", { name: "Resume Gmail · a@x.com" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove Gmail · a@x.com" }));
    expect(screen.getByText("Disconnect and remove?")).toBeTruthy();
    expect(api.calls).not.toContain("disconnect");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect and remove" }));
    await waitFor(() => expect(screen.queryAllByTestId("source-row")).toHaveLength(0));
    expect(api.calls).toContain("disconnect");
    expect(lastSources.find(x => x.serviceId === "c1")).toMatchObject({ removed: true });
  });

  it("a Composio connection that is still connected but removed from Scout is listed under its service with +, and + brings it back", async () => {
    const api = createFakeConnectorsApi({ configured: true, services: [SVC] });
    const removed: Source = { id: "svc-c1", kind: "gmail", account: "a@x.com", label: "Gmail · a@x.com", syncState: "live", paused: true, removed: true, serviceId: "c1" };
    render(<Spy api={api} initial={withSources([removed])} />);
    await waitFor(() => expect(screen.getByTestId("sources-empty")).toBeTruthy());
    openService("Gmail");
    await waitFor(() => expect(within(screen.getByTestId("group-composio")).getByRole("button", { name: "Add a@x.com" })).toBeTruthy());
    fireEvent.click(within(screen.getByTestId("group-composio")).getByRole("button", { name: "Add a@x.com" }));
    expect(lastSources.find(x => x.serviceId === "c1")).toMatchObject({ removed: false, paused: false });
    expect(within(screen.getByTestId("group-composio")).getByRole("button", { name: "a@x.com is added" })).toBeTruthy();
    // The same connection does not show under another service.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    choose("Slack");
    expect(within(screen.getByTestId("group-composio")).queryByText("a@x.com")).toBeNull();
    expect(within(screen.getByTestId("group-composio")).getByText("No Slack accounts in Composio yet.")).toBeTruthy();
  });

  it("rows say where each source is connected from", () => {
    const api = createFakeConnectorsApi({ configured: true });
    const svcSrc: Source = { ...agent("s1"), harnessAccount: undefined, serviceId: "c1" };
    render(<Host api={api} initial={withSources([svcSrc, agent("a1")])} />);
    const rows = screen.getAllByTestId("source-row").map(r => r.textContent ?? "");
    expect(rows.some(t => t.includes("via Composio"))).toBe(true);
    expect(rows.some(t => t.includes("via agent account Codex · LC"))).toBe(true);
  });

  it("every row carries an origin badge (text for screen readers; sighted users get it in the status chip tooltip), for Composio, agent account and detected", () => {
    const api = createFakeConnectorsApi({ configured: true });
    const svcSrc: Source = { ...agent("s1"), harnessAccount: undefined, serviceId: "c1" };
    const detected: Source = { ...agent("d1"), harnessAccount: undefined };
    render(<Host api={api} initial={withSources([svcSrc, agent("a1"), detected])} />);
    const badges = screen.getAllByTestId("source-origin");
    const by = (k: string) => badges.find(b => b.getAttribute("data-origin") === k)!;
    expect(by("service").textContent).toBe("via Composio");
    expect(by("agent").textContent).toBe("via agent account Codex · LC");
    expect(by("detected").textContent).toBe("Detected on this Mac");
  });

  it("showRunInflow=false hides Run inflow now; the default shows it", () => {
    const api = createFakeConnectorsApi({ configured: true });
    const base = withSources([agent("a1")]);
    const { rerender } = render(<SourcesTab state={base} now={TEST_NOW} api={api} onSourcesChange={() => {}} onWorkspaceAction={noop} onRunInflow={() => {}} />);
    expect(screen.getByRole("button", { name: "Run inflow now" })).toBeTruthy();
    rerender(<SourcesTab state={base} now={TEST_NOW} api={api} onSourcesChange={() => {}} onWorkspaceAction={noop} onRunInflow={() => {}} showRunInflow={false} />);
    expect(screen.queryByRole("button", { name: "Run inflow now" })).toBeNull();
  });

  it("the page lists one section only: no Agent mailboxes, no global switch, no Detected section", () => {
    const api = createFakeConnectorsApi({ configured: true });
    render(<Host api={api} initial={withSources([agent("a1"), agent("a2", { paused: true })])} />);
    expect(screen.getByRole("region", { name: "Connected services" })).toBeTruthy();
    expect(screen.queryByText("Agent mailboxes")).toBeNull();
    expect(screen.queryByRole("switch", { name: "Use mailboxes your agents can reach" })).toBeNull();
    expect(screen.queryByText(/Detected on your host/)).toBeNull();
    // a2 is Off and was never added with the new flag: not a source, so not a row.
    expect(screen.getAllByTestId("source-row")).toHaveLength(1);
  });

  it("an On agent row can be turned Off and stays listed; Remove takes it out", () => {
    render(<Spy api={createFakeConnectorsApi({ configured: true })} initial={withSources([agent("a1"), agent("a2")])} />);
    fireEvent.click(screen.getByRole("switch", { name: "Pause Gmail · a1" }));
    expect(screen.getAllByTestId("source-row")).toHaveLength(2);
    expect(lastSources.find(x => x.id === "a1")).toMatchObject({ paused: true, added: true });
    fireEvent.click(screen.getByRole("button", { name: "Remove Gmail · a1" }));
    expect(screen.getAllByTestId("source-row")).toHaveLength(1);
    expect(lastSources.find(x => x.id === "a1")).toMatchObject({ removed: true });
  });

  it("step 2 lists Composio and agent connections; + adds an agent mailbox, the row flips to Added, the page list grows and the dialog stays open", async () => {
    const api = createFakeConnectorsApi({ configured: true, services: [SVC] });
    render(<Agents api={api} initial={withSources([])} />);
    await waitFor(() => expect(screen.getAllByTestId("source-row")).toHaveLength(1));
    openService("Gmail");
    const agentGroup = screen.getByRole("region", { name: "Codex · LC" });
    expect(within(agentGroup).getAllByTestId("connection-row")).toHaveLength(2);
    expect(within(agentGroup).queryByText("lc@lc.com", { selector: "[title]" })).toBeTruthy();
    fireEvent.click(within(agentGroup).getByRole("button", { name: "Add denis@lc.com" }));
    expect(within(agentGroup).getByRole("button", { name: "denis@lc.com is added" })).toBeTruthy();
    expect((within(agentGroup).getByRole("button", { name: "denis@lc.com is added" }) as HTMLButtonElement).disabled).toBe(true);
    expect(lastSources.find(x => x.account === "denis@lc.com")).toMatchObject({ added: true, paused: false, harnessAccount: "acc", kind: "gmail" });
    expect(screen.getByTestId("add-source-dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByTestId("add-source-dialog")).toBeNull();
    expect(screen.getAllByTestId("source-row")).toHaveLength(2);
    expect(screen.getByText("2 active")).toBeTruthy();
  });

  it("Calendar shows the agent's calendars only; services nobody else offers show just the Composio group", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    render(<Agents api={api} initial={withSources([])} />);
    openService("Google Calendar");
    expect(within(screen.getByRole("region", { name: "Codex · LC" })).getAllByTestId("connection-row")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    choose("Google Drive");
    expect(screen.queryByTestId("group-agent")).toBeNull();
    expect(screen.getByTestId("group-composio")).toBeTruthy();
  });

  it("Refresh agent connections asks the agents; a failure is shown with its reason", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    const refresh = vi.fn().mockRejectedValueOnce(new Error("LC: no thread")).mockResolvedValueOnce(undefined);
    render(<Agents api={api} initial={withSources([])} onRefreshAgents={refresh} />);
    openService("Gmail");
    fireEvent.click(screen.getByRole("button", { name: /Refresh agent connections/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not refresh agent connections: LC: no thread"));
    fireEvent.click(screen.getByRole("button", { name: /Refresh agent connections/ }));
    await waitFor(() => expect(screen.queryByText(/Could not refresh/)).toBeNull());
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("Escape closes the dialog, and it reopens on step 1", async () => {
    render(<Host api={createFakeConnectorsApi({ configured: true })} />);
    openService("Gmail");
    fireEvent.keyDown(screen.getByTestId("add-source-dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("add-source-dialog")).toBeNull());
    openAdd();
    expect(within(screen.getByTestId("add-source-dialog")).getByText("Choose a service")).toBeTruthy();
  });

  it("keeps the key form out of the dialog until the provider details is opened (when a key is set)", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    render(<Host api={api} />);
    expect(screen.queryByLabelText("API key")).toBeNull();
    openService("Gmail");
    await waitFor(() => expect(screen.getByTestId("provider-pill").textContent).toBe("Connected"));
    expect(screen.queryByLabelText("API key")).toBeNull();
    fireEvent.click(screen.getByText("Connected services provider"));
    expect(screen.getByLabelText("API key")).toBeTruthy();
    fireEvent.click(screen.getByText("Connected services provider"));
    expect(screen.queryByLabelText("API key")).toBeNull();
  });

  it("pending sign-ins never appear as Connected services rows; Cancel deletes the attempt at the provider", async () => {
    const stale = { ...SVC, id: "p1", account: null, status: "initiated" as const, connectedAt: new Date(TEST_NOW - 3 * 86_400_000).toISOString() };
    const api = createFakeConnectorsApi({ configured: true, services: [SVC, stale] });
    render(<Host api={api} openExternal={() => {}} />);
    const svcRows = () => screen.getAllByTestId("source-row").filter(r => r.textContent?.includes("a@x.com"));
    await waitFor(() => expect(svcRows().length).toBe(1));
    expect(screen.queryByText("Waiting for sign-in")).toBeNull();
    openService("Slack");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: NEW_ACCOUNT })); });
    await waitFor(() => expect(screen.getByTestId("connect-waiting").textContent).toContain("Waiting for Slack sign-in in your browser"));
    expect(screen.queryByText("Waiting for sign-in")).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel" })); });
    await waitFor(() => expect(api.calls).toContain("cancelPending"));
    expect(screen.queryByTestId("connect-waiting")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(svcRows().length).toBe(1);
  });

  it("a failed cancel is shown as a red alert", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    render(<Host api={api} openExternal={() => {}} />);
    openService("Gmail");
    await waitFor(() => expect((screen.getByRole("button", { name: NEW_ACCOUNT }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: NEW_ACCOUNT })); });
    await screen.findByTestId("connect-waiting");
    api.failNext("cancelPending", "HTTP 500 boom");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel" })); });
    await waitFor(() => expect(document.body.textContent).toContain("HTTP 500 boom"));
  });

  it("hides last check when it is older than the connection", async () => {
    const base = makeTestState();
    const fresh = { ...SVC, connectedAt: new Date(TEST_NOW + 1000).toISOString() };
    render(<Host api={createFakeConnectorsApi({ configured: true, services: [fresh] })} initial={{ ...base, checks: { ...base.checks, checks: [{ ...(base.checks.checks[0] ?? ({} as never)), startedAt: TEST_NOW - 3 * 86_400_000, finishedAt: TEST_NOW - 3 * 86_400_000 }] } }} />);
    await waitFor(() => expect(screen.getAllByTestId("source-row").some(r => r.textContent?.includes("a@x.com"))).toBe(true));
    const row = screen.getAllByTestId("source-row").find(r => r.textContent?.includes("a@x.com"))!;
    expect(row.textContent).not.toContain("last check");
  });
  describe("nicknames", () => {
    const named = (extra: Partial<Source> = {}) => withSources([agent("lucy", { account: "lucy@livecase.com", label: "Gmail · lucy@livecase.com", ...extra })]);
    const rowOf = () => screen.getAllByTestId("source-row")[0]!;

    it("keeps the full identity visible and saves a nickname on Enter through onSourcesChange", () => {
      render(<Spy api={createFakeConnectorsApi({ configured: true })} initial={named()} />);
      expect(rowOf().textContent).toContain("Gmail · lucy@livecase.com");
      fireEvent.click(within(rowOf()).getByRole("button", { name: /Add nickname/ }));
      const input = within(rowOf()).getByLabelText(/^Nickname for/) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "  Lucy  " } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(lastSources[0]!.nickname).toBe("Lucy");
      expect(rowOf().textContent).toContain("Gmail · lucy@livecase.com");
      expect(within(rowOf()).getByRole("button", { name: /Nickname for .*Lucy/ }).textContent).toBe("Lucy");
    });
    it("saves on blur, cancels on Escape, clears when emptied", () => {
      render(<Spy api={createFakeConnectorsApi({ configured: true })} initial={named({ nickname: "Lucy" })} />);
      const open = () => fireEvent.click(within(rowOf()).getByRole("button", { name: /Nickname for/ }));
      open();
      let input = within(rowOf()).getByLabelText(/^Nickname for/);
      fireEvent.change(input, { target: { value: "Nope" } });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(lastSources[0]!.nickname).toBe("Lucy");
      open();
      input = within(rowOf()).getByLabelText(/^Nickname for/);
      fireEvent.change(input, { target: { value: "Boss" } });
      fireEvent.blur(input);
      expect(lastSources[0]!.nickname).toBe("Boss");
      open();
      input = within(rowOf()).getByLabelText(/^Nickname for/);
      fireEvent.change(input, { target: { value: "   " } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(lastSources[0]!.nickname).toBeUndefined();
      expect(within(rowOf()).getByRole("button", { name: /Add nickname/ })).toBeTruthy();
    });
  });
});


/** The whole ScoutState behind the tab, driven by the real reducer, so an assignment changes what the page shows. */
const PROJECTS: ScoutProject[] = [
  { id: "p-site", name: "Website", workspaceIds: ["lc"] },
  { id: "p-bill", name: "Billing", workspaceIds: ["lc", "rs"] },
  { id: "p-side", name: "Side hustle", workspaceIds: [] },
];
function Live({ initial, seen, assignment = { projects: PROJECTS }, ...rest }: { initial: ScoutState; seen?: { actions: WorkspaceAction[] }; assignment?: { projects: ScoutProject[] } | null } & Partial<SourcesTabProps>) {
  const [state, setState] = useState(initial);
  return <SourcesTab state={state} now={TEST_NOW} api={createFakeConnectorsApi({ configured: true })} assignment={assignment ?? undefined}
    onSourcesChange={sources => setState(s => ({ ...s, items: { ...s.items, sources } }))}
    onWorkspaceAction={a => { seen?.actions.push(a); setState(s => reduce(s, a)); }} {...rest} />;
}
const liveState = (): ScoutState => {
  const s = makeTestState();
  return { ...s, items: { ...s.items, sources: s.items.sources.map(x => ({ ...x, added: true })), workspaces: [...s.items.workspaces, { id: "empty", name: "Empty", color: "#112233", order: 9, collapsed: false }] } };
};
const wsBox = (id: string) => within(screen.getByTestId(`ws-${id}`));
const openPicker = (name: string) => { fireEvent.click(screen.getByRole("combobox", { name: `Workspace for ${name}` })); return within(screen.getByRole("listbox", { name: `Choices for ${name}` })); };

describe("SourcesTab: assigning inboxes to Freddai workspaces and projects", () => {
  const unassignedSlack = (): ScoutState => {
    const s = liveState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-slack-lc" ? { ...x, workspaceId: undefined } : x));
    return s;
  };

  it("groups the source rows by Freddai workspace with no dropdown on a linked row, a red trash with an accessible name, and a Link source button per group", () => {
    render(<Live initial={liveState()} />);
    expect(screen.getByRole("heading", { name: "Sources by workspace" })).toBeTruthy();
    expect(screen.queryByText("Where your inflow comes from")).toBeNull();
    expect(screen.getByText(/Each source belongs to a workspace or one of its projects/)).toBeTruthy();
    const lcRows = wsBox("lc").getAllByTestId("source-row");
    expect(lcRows.length).toBeGreaterThan(0);
    for (const r of lcRows) expect(within(r).queryByRole("combobox")).toBeNull();
    expect(within(lcRows[0]!).getByRole("button", { name: /^Unlink Gmail · LiveCase from LiveCase$/ }).className).toContain("srcs-trash");
    expect(wsBox("rs").getAllByTestId("source-row")).toHaveLength(2);
    expect(wsBox("empty").queryAllByTestId("source-row")).toHaveLength(0);
    expect(wsBox("empty").getByText("No sources linked yet.")).toBeTruthy();
    expect(wsBox("empty").getByRole("button", { name: "Link source to Empty" })).toBeTruthy();
    expect(screen.queryByTestId("ws-unassigned")).toBeNull();
    expect(screen.queryByRole("button", { name: /New workspace/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete workspace|Rename workspace/ })).toBeNull();
  });

  it("Link source lists the sources that are not in that group yet, and picking one links it there with one inbox_move", () => {
    const seen = { actions: [] as WorkspaceAction[] };
    render(<Live initial={liveState()} seen={seen} />);
    fireEvent.click(within(screen.getByTestId("ws-rs")).getByRole("button", { name: "Link source to Recursive Solutions" }));
    const menu = within(screen.getByRole("menu", { name: "Sources to link to Recursive Solutions" }));
    expect(menu.queryByRole("menuitem", { name: /Recursive Solutions$/ })).toBeNull();
    fireEvent.click(menu.getByRole("menuitem", { name: /Gmail · LiveCase/ }));
    expect(seen.actions).toEqual([{ type: "inbox_move", sourceId: "s-gmail-lc", workspaceId: "rs" }]);
    expect(wsBox("rs").getAllByTestId("source-row")).toHaveLength(3);
  });

  it("a source linked to a project shows under that project inside its workspace; the project group has its own Link source", () => {
    const seen = { actions: [] as WorkspaceAction[] };
    const s = liveState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-slack-lc" ? { ...x, workspaceId: "lc", projectId: "p-site" } : x));
    render(<Live initial={s} seen={seen} />);
    const sub = within(wsBox("lc").getByRole("group", { name: "Project Website" }));
    expect(sub.getAllByTestId("source-row")).toHaveLength(1);
    expect(sub.getByRole("button", { name: "Unlink Slack · LiveCase from Website" })).toBeTruthy();
    fireEvent.click(sub.getByRole("button", { name: "Link source to Website" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Sources to link to Website" })).getByRole("menuitem", { name: /Gmail · LiveCase/ }));
    expect(seen.actions).toEqual([{ type: "inbox_move", sourceId: "s-gmail-lc", workspaceId: "lc", projectId: "p-site" }]);
    expect(within(wsBox("lc").getByRole("group", { name: "Project Website" })).getAllByTestId("source-row")).toHaveLength(2);
  });

  it("every project of a workspace is listed, empty ones too, and a source can be linked straight to an empty project", () => {
    const seen = { actions: [] as WorkspaceAction[] };
    render(<Live initial={liveState()} seen={seen} />);
    const empty = within(wsBox("lc").getByRole("group", { name: "Project Billing" }));
    expect(empty.queryAllByTestId("source-row")).toHaveLength(0);
    expect(empty.getByText("No sources linked yet.")).toBeTruthy();
    fireEvent.click(empty.getByRole("button", { name: "Link source to Billing" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Sources to link to Billing" })).getByRole("menuitem", { name: /^Slack · LiveCase/ }));
    expect(seen.actions).toEqual([{ type: "inbox_move", sourceId: "s-slack-lc", workspaceId: "lc", projectId: "p-bill" }]);
    expect(within(wsBox("lc").getByRole("group", { name: "Project Billing" })).getAllByTestId("source-row")).toHaveLength(1);
  });

  it("a workspace with many projects lists only those with sources and reaches the rest in two steps: pick the project, then the source", () => {
    const seen = { actions: [] as WorkspaceAction[] };
    const many: ScoutProject[] = [...PROJECTS, ...["p3", "p4", "p5"].map(id => ({ id, name: `Extra ${id}`, workspaceIds: ["lc"] }))];
    render(<Live initial={liveState()} seen={seen} assignment={{ projects: many }} />);
    expect(wsBox("lc").queryByRole("group", { name: "Project Extra p4" })).toBeNull();
    fireEvent.click(wsBox("lc").getByRole("button", { name: "Link to a project in LiveCase" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Extra p4" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Sources to link to Extra p4" })).getByRole("menuitem", { name: /^Gmail · LiveCase/ }));
    expect(seen.actions).toEqual([{ type: "inbox_move", sourceId: "s-gmail-lc", workspaceId: "lc", projectId: "p4" }]);
    expect(within(wsBox("lc").getByRole("group", { name: "Project Extra p4" })).getAllByTestId("source-row")).toHaveLength(1);
  });

  it("Other projects is listed even with no sources, and any project of no workspace can be linked from it", () => {
    const seen = { actions: [] as WorkspaceAction[] };
    render(<Live initial={liveState()} seen={seen} />);
    const box = within(screen.getByTestId("ws-projects-only"));
    fireEvent.click(box.getByRole("button", { name: "Link to a project in Other projects" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Side hustle" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Sources to link to Side hustle" })).getByRole("menuitem", { name: /^Slack · LiveCase/ }));
    expect(seen.actions).toEqual([{ type: "inbox_move", sourceId: "s-slack-lc", workspaceId: undefined, projectId: "p-side" }]);
    expect(within(screen.getByTestId("ws-projects-only")).getAllByTestId("source-row")).toHaveLength(1);
  });

  it("unlinking shows a toast naming the source and where it was linked", () => {
    const notes: { title: string; body: string }[] = [];
    render(<Live initial={liveState()} onNotify={t => notes.push(t)} />);
    fireEvent.click(screen.getByRole("button", { name: "Unlink Slack · LiveCase from LiveCase" }));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.title).toBe("Unlinked Slack · LiveCase from LiveCase");
    expect(notes[0]!.body).toMatch(/Unassigned/);
  });

  it("the trash on a linked row removes only the link: the source moves to Unassigned and is not deleted", () => {
    const seen = { actions: [] as WorkspaceAction[] };
    render(<Live initial={liveState()} seen={seen} />);
    fireEvent.click(screen.getByRole("button", { name: "Unlink Slack · LiveCase from LiveCase" }));
    expect(seen.actions).toEqual([{ type: "inbox_move", sourceId: "s-slack-lc", workspaceId: undefined }]);
    const un = within(screen.getByTestId("ws-unassigned"));
    expect(un.getAllByTestId("source-row")).toHaveLength(1);
    expect(un.getByRole("button", { name: "Remove Slack · LiveCase" })).toBeTruthy();
  });

  it("the picker on an unassigned row lists every workspace with its projects, then projects of no workspace, then Not assigned", () => {
    render(<Live initial={unassignedSlack()} />);
    expect(screen.getByRole("combobox", { name: "Workspace for Slack · LiveCase" }).textContent).toContain("Assign to…");
    const list = openPicker("Slack · LiveCase");
    const group = (name: string) => within(list.getByRole("group", { name }));
    expect(list.getByRole("option", { name: "Not assigned" })).toBeTruthy();
    expect(group("Workspace LiveCase").getAllByRole("option").map(o => o.getAttribute("aria-label"))).toEqual(["LiveCase, whole workspace", "Website, project in LiveCase", "Billing, project in LiveCase"]);
    expect(group("Workspace Recursive Solutions" ).getAllByRole("option").map(o => o.getAttribute("aria-label"))).toContain("Billing, project in Recursive Solutions");
    expect(group("Other projects").getAllByRole("option").map(o => o.getAttribute("aria-label"))).toEqual(["Side hustle, project without a workspace"]);
  });

  it("the picker can be searched by workspace or project name", () => {
    render(<Live initial={unassignedSlack()} />);
    openPicker("Slack · LiveCase");
    fireEvent.change(screen.getByLabelText("Search workspaces and projects"), { target: { value: "side" } });
    const list = within(screen.getByRole("listbox", { name: "Choices for Slack · LiveCase" }));
    expect(list.getAllByRole("option").map(o => o.getAttribute("aria-label") ?? o.textContent)).toEqual(["Side hustle, project without a workspace"]);
    fireEvent.change(screen.getByLabelText("Search workspaces and projects"), { target: { value: "zzz" } });
    expect(screen.getByText(/Nothing matches/)).toBeTruthy();
  });

  it("assigning an unassigned source dispatches one inbox_move with the Freddai workspace id and moves the row into the group", () => {
    const seen = { actions: [] as WorkspaceAction[] };
    render(<Live initial={unassignedSlack()} seen={seen} />);
    fireEvent.click(openPicker("Slack · LiveCase").getByRole("option", { name: "Recursive Solutions, whole workspace" }));
    expect(seen.actions).toEqual([{ type: "inbox_move", sourceId: "s-slack-lc", workspaceId: "rs" }]);
    expect(wsBox("rs").getAllByTestId("source-row")).toHaveLength(3);
    expect(screen.queryByTestId("ws-unassigned")).toBeNull();
  });

  it("picking a project stores its workspace and project; a project of no workspace stores only the project and shows under Other projects", () => {
    const seen = { actions: [] as WorkspaceAction[] };
    render(<Live initial={unassignedSlack()} seen={seen} />);
    fireEvent.click(openPicker("Slack · LiveCase").getByRole("option", { name: "Billing, project in Recursive Solutions" }));
    expect(seen.actions[0]).toEqual({ type: "inbox_move", sourceId: "s-slack-lc", workspaceId: "rs", projectId: "p-bill" });
    expect(within(wsBox("rs").getByRole("group", { name: "Project Billing" })).getAllByTestId("source-row")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Unlink Slack · LiveCase from Billing" }));
    fireEvent.click(openPicker("Slack · LiveCase").getByRole("option", { name: "Side hustle, project without a workspace" }));
    expect(seen.actions[2]).toEqual({ type: "inbox_move", sourceId: "s-slack-lc", workspaceId: undefined, projectId: "p-side" });
    expect(within(screen.getByTestId("ws-projects-only")).getAllByTestId("source-row")).toHaveLength(1);
  });

  it("an inbox without a workspace is listed under Unassigned with a prompt, and assigning it moves it out", () => {
    const s = liveState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-slack-lc" ? { ...x, workspaceId: undefined } : x));
    render(<Live initial={s} />);
    const un = within(screen.getByTestId("ws-unassigned"));
    expect(un.getByRole("status").textContent).toMatch(/Choose a workspace or project/);
    expect(un.getAllByTestId("source-row")).toHaveLength(1);
    fireEvent.click(openPicker("Slack · LiveCase").getByRole("option", { name: "LiveCase, whole workspace" }));
    expect(screen.queryByTestId("ws-unassigned")).toBeNull();
  });

  it("a Scout-only (legacy) or deleted workspace id shows as Not assigned with a note, and the source is left exactly as saved", () => {
    const s = liveState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-slack-lc" ? { ...x, workspaceId: "scout-only-ws" } : x));
    const before = s.items.sources.find(x => x.id === "s-slack-lc");
    const onSourcesChange = vi.fn();
    render(<SourcesTab state={s} now={TEST_NOW} api={createFakeConnectorsApi({ configured: true })} assignment={{ projects: PROJECTS }} onSourcesChange={onSourcesChange} onWorkspaceAction={() => {}} />);
    const un = within(screen.getByTestId("ws-unassigned"));
    expect(un.getAllByTestId("source-row")).toHaveLength(1);
    expect(un.getByTestId("assignment-stale").textContent).toMatch(/was assigned to a workspace that no longer exists/i);
    expect(screen.getByRole("combobox", { name: "Workspace for Slack · LiveCase" }).textContent).toContain("Assign to…");
    expect(s.items.sources.find(x => x.id === "s-slack-lc")).toBe(before);
    expect(onSourcesChange).not.toHaveBeenCalled();
  });

  it("a deleted project keeps the workspace and says the project no longer exists", () => {
    const s = liveState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-slack-lc" ? { ...x, workspaceId: "lc", projectId: "gone" } : x));
    render(<Live initial={s} />);
    expect(wsBox("lc").getByTestId("assignment-stale").textContent).toMatch(/project that no longer exists/);
  });

  it("without Freddai data the picker offers only Not assigned and says why", () => {
    render(<Live initial={unassignedSlack()} assignment={null as never} />);
    const list = openPicker("Slack · LiveCase");
    expect(list.getAllByRole("option").map(o => o.textContent)).toEqual(["Not assigned"]);
    expect(screen.getByText(/not available in this view/)).toBeTruthy();
  });

  it("Manage workspaces opens Freddai's workspace settings; Scout creates no workspace of its own", () => {
    const onManage = vi.fn();
    render(<Live initial={liveState()} onManageWorkspaces={onManage} />);
    fireEvent.click(screen.getByRole("button", { name: "Manage workspaces" }));
    expect(onManage).toHaveBeenCalledTimes(1);
  });

  it("focusFirstUnassigned moves focus to the first unassigned inbox's picker, once", () => {
    const s = liveState();
    s.items.sources = s.items.sources.map(x => (x.id === "s-slack-lc" ? { ...x, workspaceId: undefined } : x));
    const done = vi.fn();
    render(<Live initial={s} focusFirstUnassigned onFocusedUnassigned={done} />);
    expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Workspace for Slack · LiveCase" }));
    expect(done).toHaveBeenCalled();
  });

  it("works against the sample fixture too", () => {
    render(<Live initial={fixtureState()} />);
    expect(screen.getAllByTestId("source-row").length).toBeGreaterThan(0);
  });
});

describe("SourcesTab parked sources", () => {
  it("keeps sources of another provider untouched, hides them, says so in one line, and shows them again when that provider is back", async () => {
    const composio: Source = { id: "svc-c1", kind: "gmail", account: "a@x.com", label: "Gmail · a@x.com", syncState: "live", paused: true, nickname: "Work", workspaceId: "w1", serviceId: "c1", provider: "composio" };
    const mine: Source = { id: "svc-imap-1", kind: "gmail", account: "i@x.com", label: "Gmail · i@x.com", syncState: "live", paused: false, serviceId: "imap-1", provider: "imap" };
    const imapApi = createFakeConnectorsApi({ provider: "imap", services: [{ ...SVC, id: "imap-1", provider: "imap", account: "i@x.com" }] });
    const { unmount } = render(<Spy api={imapApi} initial={withSources([composio, mine])} />);
    expect((await screen.findByTestId("parked-sources")).textContent).toBe("1 mailbox from Composio is paused while Gmail app password is the active connection.");
    expect(screen.getAllByTestId("source-row")).toHaveLength(1);
    expect(lastSources.find(s => s.id === "svc-c1")).toBe(composio);
    unmount();
    const back = createFakeConnectorsApi({ configured: true, services: [SVC] });
    render(<Spy api={back} initial={withSources(lastSources)} />);
    await waitFor(() => expect(screen.getAllByTestId("source-row")).toHaveLength(1));
    expect(screen.queryByTestId("parked-sources")?.textContent).toContain("1 mailbox from Gmail app password");
    expect(lastSources.find(s => s.id === "svc-c1")).toMatchObject({ nickname: "Work", workspaceId: "w1", paused: true, provider: "composio" });
  });
});
