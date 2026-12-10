import { describe, expect, it } from "vitest";
import { mockSources } from "./mock-sources";
import { DISCOVERY_PROMPT, addedAgentSources, buildTriagePrompt, hasReadableIdentity, servicesGmailSources, mergeHarnesses, parseDiscoveryReply, suggestScope } from "./sources-model";
import type { SourceHarness } from "./types";

const ws = [{ id: "lc", name: "LiveCase", color: "#1" }, { id: "rs", name: "Recursive Solutions", color: "#2" }, { id: "pers", name: "Personal", color: "#3" }];

describe("parseDiscoveryReply", () => {
  const block = '{"identities":[{"kind":"gmail","address":"Luc@Recursive-Solutions.com","label":"Work","access":"read_write","via":"Gmail"},{"kind":"weird","address":"x@y.z"}],"notes":"two found"}';
  it("parses a clean fenced block and builds ids", () => {
    const r = parseDiscoveryReply("```json\n" + block + "\n```")!;
    expect(r.notes).toBe("two found");
    expect(r.identities[0]).toMatchObject({ id: "gmail:luc@recursive-solutions.com", kind: "gmail", access: "read_write", via: "Gmail", label: "Work", scope: { mode: "auto", workspaces: [] } });
    expect(r.identities[1]).toMatchObject({ id: "other:x@y.z", kind: "other", access: "unknown" });
  });
  it("tolerates prose around the block", () => {
    const r = parseDiscoveryReply("Sure! Here is what I can reach:\n```json\n" + block + "\n```\nLet me know if you need more.")!;
    expect(r.identities).toHaveLength(2);
  });
  it("finds an unfenced object and returns null when there is none", () => {
    expect(parseDiscoveryReply("I found " + block + " ok")?.identities).toHaveLength(2);
    expect(parseDiscoveryReply("I can't access any mailbox.")).toBeNull();
    expect(parseDiscoveryReply("```json\n{not json}\n```")).toBeNull();
    expect(parseDiscoveryReply('```json\n{"hello":1}\n```')).toBeNull();
  });
  it("drops duplicates and entries without an address", () => {
    const r = parseDiscoveryReply('{"identities":[{"kind":"gmail","address":"a@b.c"},{"kind":"gmail","address":"A@B.C"},{"kind":"gmail"}]}')!;
    expect(r.identities.map(i => i.id)).toEqual(["gmail:a@b.c"]);
  });
  it("has a read-only discovery prompt that names the reply shape", () => {
    expect(DISCOVERY_PROMPT).toContain("Do NOT open, read, search or summarize");
    expect(DISCOVERY_PROMPT).toContain('"identities"');
  });
});

describe("suggestScope", () => {
  it("matches initials and name tokens from the local part or domain", () => {
    expect(suggestScope({ address: "lc@gmail.com" }, ws)).toMatchObject({ workspaces: ["lc"] });
    expect(suggestScope({ address: "denis@livecase.com" }, ws)?.workspaces).toEqual(["lc"]);
    expect(suggestScope({ address: "rs@whatever.org" }, ws)?.workspaces).toEqual(["rs"]);
    expect(suggestScope({ address: "luc@recursive-solutions.com" }, ws)).toMatchObject({ workspaces: ["rs"], reason: expect.stringContaining("Recursive Solutions") });
  });
  it("sends personal providers to a Personal workspace and gives up otherwise", () => {
    expect(suggestScope({ address: "denis.dv@gmail.com" }, ws)).toMatchObject({ workspaces: ["pers"], reason: "personal mail provider" });
    expect(suggestScope({ address: "denis.dv@gmail.com" }, ws.slice(0, 2))).toBeUndefined();
    expect(suggestScope({ address: "bob@unrelated.com" }, ws)).toBeUndefined();
  });
});

describe("harness helpers", () => {
  it("merges never-asked accounts as unknown harnesses and keeps file data", () => {
    const merged = mergeHarnesses(mockSources.harnesses.slice(0, 1), [{ id: "lc-codex", name: "LC", provider: "codex" }, { id: "new", name: "New", provider: "claude", color: "#fff" }]);
    expect(merged.map(h => h.account)).toEqual(["lc-codex", "new"]);
    expect(merged[0]!.identities).toHaveLength(2);
    expect(merged[1]).toMatchObject({ status: "unknown", identities: [], color: "#fff" });
    expect(mergeHarnesses(mockSources.harnesses, undefined)).toHaveLength(5);
  });
});

describe('buildTriagePrompt', () => {
  const harness: SourceHarness = {
    account: 'acc-1', name: 'LC', provider: 'codex', status: 'discovered',
    identities: [
      { id: 'gmail:denis@livecase.com', kind: 'gmail', address: 'denis@livecase.com', access: 'read', scope: { mode: 'manual', workspaces: ['ws-lc'] } },
      { id: 'calendar:denis@rs.com', kind: 'calendar', address: 'denis@rs.com', access: 'read', scope: { mode: 'auto', workspaces: [] }, suggested: { workspaces: ['ws-rs'], reason: 'x' } },
      { id: 'gmail:spam@x.com', kind: 'gmail', address: 'spam@x.com', access: 'read', scope: { mode: 'ignore', workspaces: [] } },
    ],
  };
  const base = {
    harness, windowHours: 168, filePath: '/data/scout-inbox.json',
    workspaces: [{ id: 'ws-lc', name: 'LiveCase', color: '#0042aa' }, { id: 'ws-rs', name: 'Recursive Solutions', color: '#7c5cff' }],
  };
  it('lists non-ignored identities with source ids and omits ignored ones', () => {
    const p = buildTriagePrompt(base);
    expect(p).toContain('- gmail denis@livecase.com -> source id src-gmail-denis-livecase-com, label "Gmail · denis@livecase.com"');
    expect(p).toContain('- calendar denis@rs.com -> source id src-calendar-denis-rs-com');
    expect(p).not.toContain('spam@x.com');
  });
  it('is the v3 prompt: file path, version 3, workspaces and inboxes, no projects', () => {
    const p = buildTriagePrompt({ ...base, now: 1_700_000_000_000 });
    expect(p).toContain('/data/scout-inbox.json');
    expect(p).toContain('version 3');
    expect(p).toContain('ws-lc "LiveCase"');
    expect(p).toContain('"workspaceId":"ws-lc"');
    expect(p).not.toContain('"defaultWorkspaceId"');
    expect(p).toContain('There are no projects');
    expect(p).toContain('Do not send "projects" or "projectId"');
  });
  it('does not read paused or removed harness identities, but writes them back unchanged', () => {
    const inactive = [{ id: 'src-gmail-denis-livecase-com', kind: 'gmail', account: 'denis@livecase.com', label: 'Gmail · denis@livecase.com', syncState: 'live', paused: true, harnessAccount: 'acc-1' }, { id: 'src-calendar-denis-rs-com', kind: 'calendar', account: 'denis@rs.com', label: 'Calendar', syncState: 'live', paused: false, removed: true, harnessAccount: 'acc-1' }] as never[];
    const p = buildTriagePrompt({ ...base, inactiveSources: inactive });
    expect(p).not.toContain('- gmail denis@livecase.com ->');
    expect(p).not.toContain('- calendar denis@rs.com ->');
    expect(p).toContain('Also write these paused sources exactly as given, and do not read them');
    expect(p).toContain('"id":"src-gmail-denis-livecase-com"');
    expect(hasReadableIdentity(harness, inactive)).toBe(false);
    expect(hasReadableIdentity(harness, [])).toBe(true);
  });
  it('with agentSources, reads only the harness identities added as sources, even one that was set to "Don\'t pull"', () => {
    const added = [{ id: 'src-gmail-denis-livecase-com', kind: 'gmail', account: 'denis@livecase.com', label: 'Gmail', syncState: 'live', paused: false, added: true, harnessAccount: 'acc-1' }, { id: 'src-gmail-spam-x-com', kind: 'gmail', account: 'spam@x.com', label: 'Gmail', syncState: 'live', paused: false, added: true, harnessAccount: 'acc-1' }] as never[];
    const p = buildTriagePrompt({ ...base, agentSources: added });
    expect(p).toContain('- gmail denis@livecase.com ->');
    expect(p).not.toContain('- calendar denis@rs.com ->');
    expect(p).toContain('- gmail spam@x.com ->');
    expect(hasReadableIdentity(harness, [], added)).toBe(true);
    expect(hasReadableIdentity(harness, [], [])).toBe(false);
    expect(addedAgentSources([...added, { ...(added[0] as object), id: 'x', paused: true }, { ...(added[0] as object), id: 'y', serviceId: 'c1' }] as never[]).map(s => s.id)).toEqual(['src-gmail-denis-livecase-com', 'src-gmail-spam-x-com']);
  });
  it('does not read paused or removed connected services', () => {
    const svc = (id: string, extra: object) => ({ id, kind: 'gmail', account: `${id}@x.com`, label: id, syncState: 'live', paused: false, serviceId: `c-${id}`, ...extra }) as never;
    const all = [svc('ok', {}), svc('off', { paused: true }), svc('gone', { removed: true })];
    expect(servicesGmailSources(all).map(s => (s as { id: string }).id)).toEqual(['ok']);
    const p = buildTriagePrompt({ ...base, serviceSources: all });
    expect(p).toContain('ok@x.com');
    expect(p).not.toContain('off@x.com');
    expect(p).not.toContain('gone@x.com');
  });
  it('words the window from windowHours as an ISO since', () => {
    const now = Date.parse('2026-01-08T00:00:00.000Z');
    expect(buildTriagePrompt({ ...base, now })).toContain('since 2026-01-01T00:00:00.000Z');
    expect(buildTriagePrompt({ ...base, windowHours: 48, now })).toContain('since 2026-01-06T00:00:00.000Z');
  });
});
