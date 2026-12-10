import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), tauri: true }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => bridge.tauri, invoke: bridge.invoke }));
import { loadScoutSourcesFile, parseScoutSourcesFile } from "./source";

const PATH = "/x/scout-inbox.json";

beforeEach(() => { bridge.tauri = true; bridge.invoke.mockReset(); vi.spyOn(console, "error").mockImplementation(() => {}); });

describe("scout-sources.json", () => {
  it("defaults identities and scope, and requires version and harnesses", () => {
    const f = parseScoutSourcesFile(JSON.stringify({ version: 1, harnesses: [{ account: "a", identities: [{ kind: "gmail", address: "A@b.c" }, { id: "x", kind: "nope", address: "q", scope: { mode: "manual", projects: ["p"] } }] }, { account: "b", status: "weird" }] }));
    expect(f.harnesses[0]!.identities[0]).toMatchObject({ id: "gmail:a@b.c", access: "unknown", scope: { mode: "auto", workspaces: [] } });
    expect(f.harnesses[0]!.identities[1]).toMatchObject({ id: "x", kind: "other", scope: { mode: "manual", workspaces: [] } });
    expect(f.harnesses[1]).toMatchObject({ name: "b", status: "unknown", identities: [] });
    expect(() => parseScoutSourcesFile(JSON.stringify({ version: 2, harnesses: [] }))).toThrow(/version/);
    expect(() => parseScoutSourcesFile(JSON.stringify({ version: 1 }))).toThrow(/harnesses/);
    expect(() => parseScoutSourcesFile("nope")).toThrow(/invalid JSON/);
  });
  it("loads through an injected reader, reports missing and errors", async () => {
    bridge.tauri = true;
    const ok = await loadScoutSourcesFile({ read: async () => ({ path: PATH, exists: true, content: JSON.stringify({ version: 1, generated: 5, harnesses: [] }) }) });
    expect(ok).toMatchObject({ kind: "live", file: { generated: 5, harnesses: [] } });
    expect(await loadScoutSourcesFile({ read: async () => ({ path: PATH, exists: false, content: null }) })).toEqual({ kind: "missing", path: PATH });
    expect((await loadScoutSourcesFile({ read: async () => ({ path: PATH, exists: true, content: "{}" }) })).kind).toBe("error");
  });
});
