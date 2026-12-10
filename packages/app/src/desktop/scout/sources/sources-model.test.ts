import { describe, expect, it } from "vitest";
import type { Source } from "../types";
import type { ConnectedService, ConnectorsStatus } from "./connectors-client";
import { activeProviderOf, countActiveSources, isParkedSource, parkedByProvider, parkedLine, isActiveSource, isAddedSource, kindOfToolkit, listedSources, mergeServicesIntoSources, sourceOrigin, pollOutcome, providerPill, POLL_TIMEOUT_MS } from "./sources-model";

const svc = (o: Partial<ConnectedService> = {}): ConnectedService => ({ id: "c1", provider: "Composio", toolkit: "gmail", label: "Gmail", account: "a@x.com", status: "active", connectedAt: "2026-11-17T10:00:00Z", lastError: null, ...o });
const legacy: Source = { id: "src-1", kind: "gmail", account: "old@x.com", label: "Gmail · old", syncState: "live", paused: false };

describe("mergeServicesIntoSources", () => {
  it("adds a source per service and leaves legacy sources alone", () => {
    const out = mergeServicesIntoSources([svc()], [legacy]);
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(legacy);
    expect(out[1]).toMatchObject({ id: "svc-c1", kind: "gmail", serviceId: "c1", syncState: "live", paused: false, label: "Gmail · a@x.com" });
  });
  it("keeps paused and default workspace, and is stable (same array) when nothing changed", () => {
    const first = mergeServicesIntoSources([svc()], []);
    const edited = first.map(s => ({ ...s, paused: true, defaultWorkspaceId: "ws1" }));
    const again = mergeServicesIntoSources([svc()], edited);
    expect(again).toBe(edited);
    expect(again[0]).toMatchObject({ paused: true, defaultWorkspaceId: "ws1" });
  });
  it("maps status to sync state and drops sources of disconnected services", () => {
    expect(mergeServicesIntoSources([svc({ status: "initiated", toolkit: "slack", connectedAt: null })], [])).toEqual([]);
    const [s] = mergeServicesIntoSources([svc({ status: "active", toolkit: "slack" })], []);
    expect(s).toMatchObject({ kind: "slack", syncState: "live" });
    const upd = mergeServicesIntoSources([svc({ status: "failed" })], [s!]);
    expect(upd[0]!.syncState).toBe("error");
    expect(mergeServicesIntoSources([], [legacy, ...upd])).toEqual([legacy]);
  });
  it("maps toolkits to kinds", () => {
    expect([kindOfToolkit("googlecalendar"), kindOfToolkit("github"), kindOfToolkit("hubspot")]).toEqual(["calendar", "github", "other"]);
  });
});

describe("pollOutcome", () => {
  const pending = { toolkit: "gmail", connectionId: "c1", startedAt: 1000 };
  it("waits while initiated, finishes on active, reports failure text, times out after 3 minutes", () => {
    expect(pollOutcome([svc({ status: "initiated" })], pending, 5000).state).toBe("waiting");
    expect(pollOutcome([], pending, 5000).state).toBe("waiting");
    expect(pollOutcome([svc()], pending, 5000).state).toBe("active");
    expect(pollOutcome([svc({ status: "failed", lastError: "access denied" })], pending, 5000)).toEqual({ state: "failed", message: "access denied" });
    expect(pollOutcome([svc({ status: "initiated" })], pending, 1000 + POLL_TIMEOUT_MS).state).toBe("timeout");
  });
});

describe("providerPill", () => {
  const st = (o: Partial<ConnectorsStatus>): ConnectorsStatus => ({ provider: "Composio", configured: true, verified: true, error: null, toolkits: [], services: [], ...o });
  it("covers the four states", () => {
    expect(providerPill(st({ configured: false, verified: null }), false).label).toBe("Not set up");
    expect(providerPill(st({ verified: null }), false).label).toBe("Verifying");
    expect(providerPill(st({}), false).label).toBe("Connected");
    expect(providerPill(st({ error: "bad key" }), false)).toMatchObject({ label: "Error", detail: "bad key" });
  });
});

describe("removed sources", () => {
  it("keeps a removed service source after its connection is gone, and is inactive", () => {
    const [s] = mergeServicesIntoSources([svc()], []);
    const removed = { ...s!, removed: true };
    expect(mergeServicesIntoSources([], [removed])).toEqual([removed]);
    expect(isActiveSource(removed)).toBe(false);
    expect(isActiveSource(s!)).toBe(true);
  });
});

describe("added and active sources", () => {
  const agentOn: Source = { ...legacy, id: "a-on", harnessAccount: "acc" };
  const agentOff: Source = { ...legacy, id: "a-off", harnessAccount: "acc", paused: true };
  const agentAddedOff: Source = { ...agentOff, id: "a-added-off", added: true };
  const agentRemoved: Source = { ...agentOn, id: "a-gone", added: true, removed: true };
  it("saved agent rows count as added while On; Off ones are not sources until added again", () => {
    expect(isAddedSource(agentOn)).toBe(true);
    expect(isAddedSource(agentOff)).toBe(false);
    expect(isAddedSource(agentAddedOff)).toBe(true);
    expect(isAddedSource(agentRemoved)).toBe(false);
    expect(isAddedSource({ ...agentOff, added: false })).toBe(false);
  });
  it("a connected service is added by being connected, On or Off", () => {
    const [service] = mergeServicesIntoSources([svc()], []);
    expect(isAddedSource({ ...service!, paused: true })).toBe(true);
    expect(isAddedSource({ ...service!, removed: true })).toBe(false);
  });
  it("countActiveSources (header pill and page) counts added, On, live sources only", () => {
    const [service] = mergeServicesIntoSources([svc()], []);
    const all = [service!, agentOn, agentOff, agentAddedOff, agentRemoved, { ...service!, id: "svc-p", paused: true }, { ...agentOn, id: "a-err", syncState: "error" as const }];
    expect(countActiveSources(all)).toBe(2);
    expect(listedSources(all).map(s => s.id)).toEqual([service!.id, "a-on", "a-added-off", "svc-p", "a-err"]);
    expect(countActiveSources(listedSources(all))).toBe(countActiveSources(all));
  });
});

describe("sourceOrigin", () => {
  const accounts = [{ id: "acc-lc", name: "LC", provider: "codex" }, { id: "acc-x", name: "Work", provider: "mistral" }];
  const base: Source = { id: "s", kind: "gmail", account: "a@x.com", label: "Gmail · a@x.com", syncState: "live", paused: false };
  it("names Composio for connected services", () => {
    expect(sourceOrigin({ ...base, serviceId: "c1" }, accounts)).toEqual({ label: "Composio", kind: "service" });
    expect(sourceOrigin({ ...base, serviceId: "c1" }, accounts, "Pipedream").label).toBe("Pipedream");
  });
  it("names the agent account with its provider", () => {
    expect(sourceOrigin({ ...base, harnessAccount: "acc-lc" }, accounts)).toEqual({ label: "Codex · LC", kind: "agent" });
    expect(sourceOrigin({ ...base, harnessAccount: "acc-x" }, accounts).label).toBe("Mistral · Work");
  });
  it("says Agent when the account is unknown, Detected otherwise", () => {
    expect(sourceOrigin({ ...base, harnessAccount: "gone" }, accounts)).toEqual({ label: "Agent", kind: "agent" });
    expect(sourceOrigin(base, accounts)).toEqual({ label: "Detected", kind: "detected" });
  });
});

describe("a service source keeps the sync time the host recorded", () => {
  it("merging the services list never moves lastSyncedAt back to the connection time", () => {
    const first = mergeServicesIntoSources([svc()], [])[0]!;
    const synced = { ...first, lastSyncedAt: Date.parse("2099-01-01T00:00:00Z") };
    expect(mergeServicesIntoSources([svc()], [synced])[0]!.lastSyncedAt).toBe(synced.lastSyncedAt);
  });
});

describe("switching connectors provider keeps saved sources", () => {
  const imapSvc = svc({ id: "imap-1", provider: "imap", label: "Gmail", account: "i@x.com" });
  const saved = (): Source => ({ ...mergeServicesIntoSources([svc()], [])[0]!, nickname: "Work", workspaceId: "ws1", paused: true, lastSyncedAt: 5 });
  it("records the provider on a new service source", () => {
    expect(mergeServicesIntoSources([svc()], [], "composio")[0]).toMatchObject({ id: "svc-c1", provider: "composio" });
    expect(mergeServicesIntoSources([imapSvc], [], "imap")[0]).toMatchObject({ provider: "imap" });
  });
  it("backfills the provider on a saved source without one the first time its service is listed, keeping every other field", () => {
    const { provider: _p, ...old } = saved();
    const [out] = mergeServicesIntoSources([svc()], [old as Source], "composio");
    expect(out).toMatchObject({ provider: "composio", nickname: "Work", workspaceId: "ws1", paused: true });
    expect(mergeServicesIntoSources([svc()], [out!], "composio")[0]).toBe(out);
  });
  it("switch away: the other provider's source is kept untouched, parked and not hidden from storage; the new provider's services are added", () => {
    const s = saved();
    const out = mergeServicesIntoSources([imapSvc], [s], "imap");
    expect(out[0]).toBe(s);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ id: "svc-imap-1", provider: "imap" });
    expect(isParkedSource(s, "imap")).toBe(true);
    expect(isParkedSource(s, "Composio")).toBe(false);
    expect(parkedByProvider(out, "imap")).toEqual([{ provider: "composio", count: 1 }]);
    expect(parkedByProvider(out, "composio")).toEqual([{ provider: "imap", count: 1 }]);
  });
  it("switch back: the source reappears exactly as it was and is no longer parked", () => {
    const s = saved();
    const away = mergeServicesIntoSources([imapSvc], [s], "imap");
    const back = mergeServicesIntoSources([svc()], away, "composio");
    expect(away.find(x => x.id === s.id)).toBe(s);
    // Back on its own provider it is merged as any live source (connectedAt refreshes lastSyncedAt); everything the user set is intact.
    expect(back.find(x => x.id === s.id)).toMatchObject({ nickname: "Work", workspaceId: "ws1", paused: true, provider: "composio", serviceId: "c1" });
    expect(parkedByProvider(back, "composio")).toEqual([{ provider: "imap", count: 1 }]);
  });
  it("a source of the ACTIVE provider whose service disappeared is still dropped; one with no provider too; a removed one stays", () => {
    const s = saved();
    expect(mergeServicesIntoSources([], [s], "composio")).toEqual([]);
    const { provider: _p, ...old } = s;
    expect(mergeServicesIntoSources([], [old as Source], "composio")).toEqual([]);
    expect(mergeServicesIntoSources([], [{ ...s, removed: true }], "composio")).toEqual([{ ...s, removed: true }]);
  });
  it("without an active provider nothing is parked (old behaviour)", () => {
    const s = saved();
    expect(mergeServicesIntoSources([], [s])).toEqual([]);
    expect(isParkedSource(s, undefined)).toBe(false);
  });
  it("a parked source with the same service id as a new service does not swallow it", () => {
    const s = saved();
    const out = mergeServicesIntoSources([svc({ provider: "imap" })], [s], "imap");
    expect(out[0]).toBe(s);
    expect(out[1]).toMatchObject({ serviceId: "c1", provider: "imap" });
  });
  it("names the parked sources in one plain line with provider display names", () => {
    expect(activeProviderOf({ provider: "IMAP" })).toBe("imap");
    expect(parkedLine([{ provider: "composio", count: 2 }], "imap")).toBe("2 mailboxes from Composio are paused while Gmail app password is the active connection.");
    expect(parkedLine([{ provider: "composio", count: 1 }, { provider: "apple_mail", count: 1 }], "google")).toBe("1 mailbox from Composio and 1 mailbox from Apple Mail are paused while Your own Google app is the active connection.");
  });
});
