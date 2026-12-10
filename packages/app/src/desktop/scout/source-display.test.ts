import { describe, expect, it } from "vitest";
import { sourceDisplayName } from "./source-display";
import { groupBySource } from "./rules/rules-model";
import { buildItemPrompt } from "./item/prompt";
import { makeTestState } from "./overview/test-state";

const base = { label: "Gmail · lucy@livecase.com" };
describe("sourceDisplayName", () => {
  it("uses the nickname when set, trims it, and falls back to the label", () => {
    expect(sourceDisplayName({ ...base, nickname: " Lucy " })).toBe("Lucy");
    expect(sourceDisplayName({ ...base, nickname: "  " })).toBe(base.label);
    expect(sourceDisplayName(base)).toBe(base.label);
    expect(sourceDisplayName(base, "lucy@livecase.com")).toBe("lucy@livecase.com");
    expect(sourceDisplayName({ ...base, nickname: "Lucy" }, "lucy@livecase.com")).toBe("Lucy");
  });
  it("is used by bucket grouping and the item prompt, which still keeps the real label", () => {
    const st = makeTestState();
    const src = { ...st.items.sources[0]!, nickname: "Personal" };
    const bucket = { ...st.buckets.buckets[0]!, sourceIds: [src.id] };
    const s2 = { ...st, items: { ...st.items, sources: [src, ...st.items.sources.slice(1)] } };
    expect(groupBySource(s2, [bucket])[0]!.label).toBe("Personal");
    const item = st.items.items[0]!;
    const p = buildItemPrompt(item, { source: src } as never, "hi");
    expect(p).toContain(`Source: ${src.label} (nickname "Personal")`);
  });
});
