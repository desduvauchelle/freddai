import { afterEach, expect, it, vi } from "vitest";

const nativeInvoke = vi.hoisted(() => vi.fn(async (command: string) => { throw new Error(`Command ${command} not found`); }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: nativeInvoke, isTauri: () => true }));
import { configureAgentTransport } from "@freddai/shared/agent/transport";
import { prepareTriagePrompt, loadBucketActivation, loadTriageBuckets, loadTriageInbox } from "./sources-model";

afterEach(() => nativeInvoke.mockClear());

it("the inflow pull reads Scout files through the configured (paired host) transport, never local scout_file_read", async () => {
  const host = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command === "scout_file_read") return { path: `/x/${args?.name}`, exists: false, content: null };
    throw new Error(`unexpected ${command}`);
  });
  configureAgentTransport(host as never);
  expect(await loadTriageBuckets()).toEqual([]);
  expect((await loadTriageInbox()).knownItems).toEqual([]);
  expect(host.mock.calls.map(c => c[0])).toEqual(["scout_file_read", "scout_file_read"]);
  expect(nativeInvoke).not.toHaveBeenCalled();
});

it("bucket activation uses the supplied (companion) api instead of the desktop one", async () => {
  const api = { state: vi.fn(async () => ({ buckets: [{ bucket_id: "b1", mode: "draft" as const, paused: false }] })) };
  expect(Object.keys(await loadBucketActivation(api))).toEqual(["b1"]);
  expect(nativeInvoke).not.toHaveBeenCalled();
});

it("checks the private skill on the paired host before building the pull prompt, without embedding it", async () => {
  const host = vi.fn(async (command: string) => {
    if (command === "scout_skill_list") return { dir: "/private/tone", exists: true, entries: [{ path: "tone/SKILL.md", kind: "file" }] };
    if (command === "scout_skill_read_text") return "Use the bucket-specific tone.";
    throw new Error(command);
  });
  configureAgentTransport(host as never);
  const { prompt, skillFailures } = await prepareTriagePrompt({
    harness: { account: "fixture", name: "Fixture", provider: "codex", status: "discovered", identities: [] },
    buckets: [{ id: "b", name: "Replies", description: "Reply drafts", code: "RE", enabled: true, priority: 1, workspaceId: "w",
      trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [] }, stopIf: [], followThrough: false,
      steps: [{ id: "step", kind: "use_skill", label: "Use a skill", skillName: "tone" }], createdAt: 0, updatedAt: 0 }],
    workspaces: [], filePath: "/fixture.json", windowHours: 1,
  });
  expect(prompt).not.toContain("Use the bucket-specific tone.");
  expect(prompt).toContain('"skill":"tone"');
  expect(skillFailures).toEqual([]);
  expect(host).toHaveBeenCalledWith("scout_skill_read_text", { bucketId: "b", path: "tone/SKILL.md" });
});

it("a bucket whose skill is missing is left out of the prompt and reported; other buckets still pull", async () => {
  const host = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command === "scout_skill_list") return args?.bucketId === "bad" ? { dir: "/private/gone", exists: false, entries: [] } : { dir: "/private/tone", exists: true, entries: [{ path: "tone/SKILL.md", kind: "file" }] };
    if (command === "scout_skill_read_text") return "x";
    throw new Error(command);
  });
  configureAgentTransport(host as never);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const mk = (id: string, name: string) => ({ id, name, description: name, code: "XX", enabled: true, priority: 1, workspaceId: "w",
    trigger: "new_message" as const, sourceIds: [], conditions: { match: "all" as const, rules: [] }, stopIf: [], followThrough: false,
    steps: [{ id: "step", kind: "use_skill" as const, label: "Use a skill", skillName: "tone" }], createdAt: 0, updatedAt: 0 });
  const { prompt, skillFailures } = await prepareTriagePrompt({
    harness: { account: "fixture", name: "Fixture", provider: "codex", status: "discovered", identities: [] },
    buckets: [mk("good", "GOODBUCKET"), mk("bad", "BADBUCKET")], workspaces: [], filePath: "/fixture.json", windowHours: 1,
  });
  expect(prompt).toContain("GOODBUCKET");
  expect(prompt).not.toContain("BADBUCKET");
  expect(skillFailures).toHaveLength(1);
  expect(skillFailures[0]).toMatchObject({ bucketId: "bad", bucketName: "BADBUCKET" });
  expect(skillFailures[0]!.message).toMatch(/no SKILL.md/);
  expect(err).toHaveBeenCalledWith("scout-skills.load_failed", expect.objectContaining({ bucketId: "bad" }));
  err.mockRestore();
});

it("a pull refuses an inbox file the host has not migrated to version 3, naming the problem, instead of running on stale data", async () => {
  const stale = JSON.stringify({ version: 2, generated: 1, sources: [], workspaces: [], projects: [], items: [] });
  const host = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (command === "scout_file_read") return { path: `/x/${args?.name}`, exists: args?.name === "scout-inbox.json", content: args?.name === "scout-inbox.json" ? stale : null };
    throw new Error(`unexpected ${command}`);
  });
  configureAgentTransport(host as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(loadTriageInbox()).rejects.toThrow("Scout data has not been migrated (inbox version 2)");
});
