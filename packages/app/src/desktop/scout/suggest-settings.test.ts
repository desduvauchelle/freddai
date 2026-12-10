import { describe, expect, it } from "vitest";
import { suggestLastRunAt } from "./suggest-settings";
import { reduce } from "./scout-reducer";
import { fixtureState } from "./fixture";
import { parseBucketsFile } from "./store";

const NOW = 1_800_000_000_000;

describe("settings in scout-buckets.json", () => {
  it("the reducer patches the last run, the selector reads it", () => {
    const s0 = fixtureState();
    const s1 = reduce(s0, { type: "suggest_settings", patch: { suggestLastRunAt: NOW } });
    expect(suggestLastRunAt(s1)).toBe(NOW);
  });
  it("round-trips through parseBucketsFile; an old suggestCadence in the file is ignored, not an error", () => {
    const raw = JSON.stringify({ version: 2, buckets: [], rulesLearned: [], settings: { suggestLastRunAt: 5 } });
    expect(parseBucketsFile(raw).settings).toEqual({ suggestLastRunAt: 5 });
    expect(parseBucketsFile(JSON.stringify({ version: 2, buckets: [], rulesLearned: [], settings: { suggestCadence: "off", suggestLastRunAt: 5 } })).settings).toEqual({ suggestLastRunAt: 5 });
    expect(parseBucketsFile(JSON.stringify({ version: 2, buckets: [], rulesLearned: [] })).settings).toBeUndefined();
  });
});
