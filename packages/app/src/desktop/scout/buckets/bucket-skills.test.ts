import { afterEach, describe, expect, it, vi } from "vitest";
import { loadBucketSkillContexts } from "./bucket-skills";

const entry = (path: string) => ({ path, name: path.split("/").pop()!, kind: "file" as const, size: 1, mtime: 0 });

afterEach(() => vi.restoreAllMocks());

describe("loadBucketSkillContexts failures", () => {
  it("one bucket with a missing SKILL.md does not abort the others and is returned in failures", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const api = {
      list: async (bucketId: string, skill: string) => bucketId === "bad" ? { dir: `/d/${bucketId}/${skill}`, exists: false, entries: [] } : { dir: `/d/${bucketId}/${skill}`, exists: true, entries: [entry(`${skill}/SKILL.md`)] },
      readText: async () => "BODY",
    };
    const steps = [{ kind: "use_skill", skillName: "tone" }];
    const out = await loadBucketSkillContexts([{ id: "a", steps }, { id: "bad", steps }, { id: "c", steps }], api);
    expect(Object.keys(out.contexts)).toEqual(["a", "c"]);
    expect(out.failures).toHaveLength(1);
    expect(out.failures[0]).toMatchObject({ bucketId: "bad" });
    expect(out.failures[0]!.message).toMatch(/no SKILL.md/);
    expect(err).toHaveBeenCalledWith("scout-skills.load_failed", expect.objectContaining({ bucketId: "bad" }));
  });
  it("a thrown host error is a failure for that bucket only", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const api = {
      list: async (bucketId: string, skill: string) => { if (bucketId === "x") throw new Error("host down"); return { dir: "/d", exists: true, entries: [entry(`${skill}/SKILL.md`)] }; },
      readText: async () => "B",
    };
    const steps = [{ kind: "use_skill", skillName: "t" }];
    const out = await loadBucketSkillContexts([{ id: "x", steps }, { id: "y", steps }], api);
    expect(out.failures).toEqual([{ bucketId: "x", message: "host down" }]);
    expect(Object.keys(out.contexts)).toEqual(["y"]);
  });
});
