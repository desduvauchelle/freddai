import { describe, expect, it } from "vitest";
import type { Source } from "../types";
import type { SourceHarness } from "../../scout-inbox/types";
import type { ConnectedService } from "./connectors-client";
import { DEFAULT_SERVICES, addConnection, addStepReducer, addStepTitle, connectResult, groupConnections, serviceChoices } from "./add-source-model";

const svc = (o: Partial<ConnectedService> = {}): ConnectedService => ({ id: "c1", provider: "Composio", toolkit: "gmail", label: "Gmail", account: "a@x.com", status: "active", connectedAt: "2026-11-17T10:00:00Z", lastError: null, ...o });
const scope = { mode: "auto" as const, workspaces: [], projects: [] };
const harness = (o: Partial<SourceHarness> = {}): SourceHarness => ({
  account: "acc", name: "LC", provider: "codex", status: "discovered",
  identities: [
    { id: "g1", kind: "gmail", address: "lc@lc.com", access: "read", scope },
    { id: "g2", kind: "gmail", address: "denis@lc.com", label: "Denis", access: "read", scope },
    { id: "c1", kind: "calendar", address: "lc@lc.com", access: "read", scope },
    { id: "o1", kind: "outlook", address: "o@lc.com", access: "read", scope },
  ],
  ...o,
});
const composioSource: Source = { id: "svc-c1", kind: "gmail", account: "a@x.com", label: "Gmail · a@x.com", syncState: "live", paused: false, serviceId: "c1" };

describe("step logic", () => {
  it("choosing a service only moves to its connections; Back returns to the list", () => {
    const s1 = addStepReducer({ step: "services" }, { type: "choose", slug: "gmail" });
    expect(s1).toEqual({ step: "connections", slug: "gmail" });
    expect(addStepReducer(s1, { type: "back" })).toEqual({ step: "services" });
    expect(addStepReducer({ step: "services" }, { type: "back" })).toEqual({ step: "services" });
  });
  it("titles: Choose a service, then <Service> connections", () => {
    const choices = serviceChoices(undefined);
    expect(addStepTitle({ step: "services" }, choices)).toBe("Choose a service");
    expect(addStepTitle({ step: "connections", slug: "googlecalendar" }, choices)).toBe("Google Calendar connections");
    expect(addStepTitle({ step: "connections", slug: "weird" }, choices)).toBe("weird connections");
  });
  it("lists the eight services, from the provider when it has toolkits", () => {
    expect(DEFAULT_SERVICES.map(s => s.label)).toEqual(["Gmail", "Google Calendar", "Slack", "Google Drive", "Google Meet", "Notion", "Linear", "GitHub"]);
    expect(serviceChoices([{ slug: "x", label: "X", kinds: [] }])).toEqual([{ slug: "x", label: "X" }]);
    expect(serviceChoices([])).toBe(DEFAULT_SERVICES);
  });
});

describe("groupConnections", () => {
  it("groups Composio first, then one group per agent, and marks what is already added", () => {
    const g = groupConnections({ slug: "gmail", services: [svc(), svc({ id: "c2", account: "b@x.com" }), svc({ id: "c3", toolkit: "slack", account: "s" }), svc({ id: "c4", status: "initiated", account: null })], harnesses: [harness()], sources: [composioSource, { ...composioSource, id: "x", serviceId: "c2", removed: true }] });
    expect(g.map(x => [x.id, x.title])).toEqual([["composio", "Composio"], ["agent:acc", "Codex · LC"]]);
    expect(g[0]!.candidates.map(c => [c.title, c.added])).toEqual([["a@x.com", true], ["b@x.com", false]]);
    expect(g[1]!.candidates.map(c => [c.title, c.detail, c.added])).toEqual([["lc@lc.com", undefined, false], ["denis@lc.com", "Denis", false]]);
  });
  it("an agent mailbox is Added when a source with its id exists, or the same address is already read through Composio", () => {
    const added: Source = { id: "src-gmail-lc-lc-com", kind: "gmail", account: "lc@lc.com", label: "Gmail · lc", syncState: "live", paused: false, added: true, harnessAccount: "acc" };
    const viaComposio: Source = { ...composioSource, account: "DENIS@lc.com" };
    const g = groupConnections({ slug: "gmail", services: [], harnesses: [harness()], sources: [added, viaComposio] });
    expect(g[1]!.candidates.map(c => c.added)).toEqual([true, true]);
  });
  it("a removed or Off-and-never-added agent source is not Added", () => {
    const off: Source = { id: "src-gmail-lc-lc-com", kind: "gmail", account: "lc@lc.com", label: "Gmail · lc", syncState: "live", paused: true, harnessAccount: "acc" };
    const gone: Source = { ...off, id: "src-gmail-denis-lc-com", account: "denis@lc.com", paused: false, removed: true };
    expect(groupConnections({ slug: "gmail", services: [], harnesses: [harness()], sources: [off, gone] })[1]!.candidates.map(c => c.added)).toEqual([false, false]);
  });
  it("keeps calendars, mail and other kinds apart (outlook is not Gmail)", () => {
    expect(groupConnections({ slug: "googlecalendar", services: [], harnesses: [harness()], sources: [] })[1]!.candidates.map(c => c.title)).toEqual(["lc@lc.com"]);
    expect(groupConnections({ slug: "gmail", services: [], harnesses: [harness()], sources: [] })[1]!.candidates.map(c => c.title)).not.toContain("o@lc.com");
  });
  it("services agents cannot reach get the Composio group only", () => {
    const g = groupConnections({ slug: "notion", services: [], harnesses: [harness()], sources: [] });
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ kind: "composio", candidates: [], empty: "No Notion accounts in Composio yet." });
  });
  it("an empty group says why, muted; an agent whose answer failed carries the error", () => {
    const g = groupConnections({ slug: "gmail", label: "Gmail", services: [], harnesses: [harness({ identities: [], status: "unknown" }), harness({ account: "b", identities: [], status: "asked" }), harness({ account: "c", identities: [], status: "no_access" }), harness({ account: "d", identities: [], status: "discovered" }), harness({ account: "e", identities: [], status: "error", error: "reply was not JSON" })], sources: [] });
    expect(g[0]!.empty).toBe("No Gmail accounts in Composio yet.");
    expect(g.slice(1).map(x => [x.empty, x.error])).toEqual([
      ["Not asked yet. Use Refresh agent connections.", undefined],
      ["Waiting for the agent's answer.", undefined],
      ["This agent can't reach any mailbox or calendar.", undefined],
      ["No Gmail mailboxes found through this agent.", undefined],
      [undefined, "reply was not JSON"],
    ]);
  });
  it("non-active Composio connections show their state", () => {
    const g = groupConnections({ slug: "gmail", services: [svc({ status: "expired" })], harnesses: [], sources: [] });
    expect(g[0]!.candidates[0]!.detail).toBeTruthy();
  });
});

describe("addConnection", () => {
  const ctx = { services: [svc()], harnesses: [harness()] };
  const target = { type: "agent" as const, harnessAccount: "acc", identityId: "g1" };
  it("adds an agent mailbox as an On, added source that carries its agent", () => {
    const out = addConnection([], target, ctx);
    expect(out).toEqual([{ id: "src-gmail-lc-lc-com", kind: "gmail", account: "lc@lc.com", label: "Gmail · lc@lc.com", syncState: "live", paused: false, added: true, harnessAccount: "acc" }]);
  });
  it("adding again an Off or removed record turns it On and un-removes it, keeping its nickname", () => {
    const old: Source = { id: "src-gmail-lc-lc-com", kind: "gmail", account: "lc@lc.com", label: "Gmail · lc", syncState: "live", paused: true, removed: true, nickname: "Lucy" };
    const out = addConnection([old], target, ctx);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ paused: false, removed: false, added: true, nickname: "Lucy", harnessAccount: "acc" });
  });
  it("brings back a removed Composio source and creates one for a connection that has none", () => {
    expect(addConnection([{ ...composioSource, removed: true, paused: true }], { type: "composio", serviceId: "c1" }, ctx)[0]).toMatchObject({ removed: false, paused: false });
    expect(addConnection([], { type: "composio", serviceId: "c1" }, ctx)[0]).toMatchObject({ id: "svc-c1", serviceId: "c1", paused: false });
  });
  it("fails loudly when the connection is no longer listed", () => {
    expect(() => addConnection([], { ...target, identityId: "nope" }, ctx)).toThrow(/no longer listed/);
    expect(() => addConnection([], { type: "composio", serviceId: "zzz" }, ctx)).toThrow(/no longer listed/);
  });
});

describe("connectResult", () => {
  it("a new account is added", () => {
    expect(connectResult([svc({ id: "c1", account: "a@x.com" })], svc({ id: "c2", account: "b@x.com" }))).toEqual({ kind: "added", email: "b@x.com" });
    expect(connectResult([], svc({ id: "c2", account: "b@x.com" }))).toEqual({ kind: "added", email: "b@x.com" });
  });
  it("the same account (any case) already active before is a duplicate", () => {
    expect(connectResult([svc({ id: "c1", account: "B@x.com" })], svc({ id: "c2", account: "b@x.com" }))).toEqual({ kind: "duplicate", email: "b@x.com" });
  });
  it("other toolkits, unfinished sign-ins and missing accounts are not duplicates", () => {
    expect(connectResult([svc({ id: "c1", toolkit: "slack", account: "b@x.com" })], svc({ id: "c2", account: "b@x.com" })).kind).toBe("added");
    expect(connectResult([svc({ id: "c1", status: "initiated", account: "b@x.com" })], svc({ id: "c2", account: "b@x.com" })).kind).toBe("added");
    expect(connectResult([svc({ id: "c1", account: null })], svc({ id: "c2", account: null }))).toEqual({ kind: "added", email: "Gmail" });
  });
});
