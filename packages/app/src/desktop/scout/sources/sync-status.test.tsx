import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "../overview/test-state";
import type { ScoutState, Source } from "../types";
import { createFakeConnectorsApi } from "./connectors-client";
import { SourcesTab } from "./SourcesTab";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
afterEach(cleanup);

const DAY = 24 * 60 * 60_000;
const SVC = { id: "c1", provider: "Composio", toolkit: "gmail", label: "Gmail", account: "a@x.com", status: "active" as const, connectedAt: new Date(TEST_NOW - 3_600_000).toISOString(), lastError: null };
const svcSource = (extra: Partial<Source> = {}): Source => ({ id: "svc-c1", kind: "gmail", account: "a@x.com", label: "Gmail · a", syncState: "live", paused: false, serviceId: "c1", provider: "composio", lastSyncedAt: TEST_NOW - 60_000, ...extra });
const stateWith = (sources: Source[]): ScoutState => { const b = makeTestState(); return { ...b, items: { ...b.items, sources } }; };
const show = (sources: Source[], api = createFakeConnectorsApi({ configured: true, services: [SVC] })) =>
  render(<SourcesTab state={stateWith(sources)} now={TEST_NOW} api={api} onSourcesChange={() => {}} onWorkspaceAction={() => {}} />);

describe("SourcesTab sync status", () => {
  it("shows a neutral Checking state, not Unverified / 0 active, until the services status arrives", async () => {
    const api = createFakeConnectorsApi({ configured: true, services: [SVC] });
    const real = api.status.bind(api);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    api.status = async () => { await gate; return real(); };
    show([svcSource()], api);
    expect(screen.queryByText("Unverified")).toBeNull();
    expect(screen.queryByText("0 active")).toBeNull();
    expect(screen.getAllByText("Checking…").length).toBeGreaterThan(0);
    await act(async () => { release(); await gate; });
    expect(await screen.findByText("1 active")).toBeTruthy();
    expect(screen.queryByText("Checking…")).toBeNull();
  });

  it("shows the failed sync on the row: pill, full error and when, instead of just Connected", async () => {
    show([svcSource({ syncState: "error", lastSyncedAt: TEST_NOW - 14 * DAY, lastError: "scout-v6/scout-inbox.json has no workspace to file new mail under", lastErrorAt: TEST_NOW - 120_000 })]);
    const err = await screen.findByTestId("source-sync-error");
    expect(err.textContent).toContain("no workspace to file new mail under");
    expect(err.textContent).toContain("2 min ago");
    expect(screen.getByText("Sync failed")).toBeTruthy();
  });

  it("flags a Gmail inbox that has not synced for a long time", async () => {
    show([svcSource({ lastSyncedAt: TEST_NOW - 3 * DAY })]);
    expect((await screen.findByTestId("source-sync-stale")).textContent).toContain("Not synced since 3 d ago");
  });
});
