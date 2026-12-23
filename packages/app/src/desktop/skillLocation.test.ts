import { expect, it } from "vitest";
import { cellVia, classifyLocation, matchesLocFilter, visibleToAgent } from "./skillLocation";

const L = (id: string) => ({ claude: "Claude", codex: "Codex" } as Record<string, string>)[id] ?? id;
it("freddy library", () => {
  const l = classifyLocation([{ managed: true, path: "/h/.freddai/skills/a" }], L);
  expect(l.label).toBe("Master Chief library"); expect(cellVia(l, "claude", "linked")).toBe("freddy");
});
it("uses a custom assistant name in labels and detail", () => {
  const l = classifyLocation([{ managed: true, path: "/h/.freddai/skills/a" }], L, "Freddie");
  expect(l.label).toBe("Freddie library"); expect(l.detail).toBe("Stored in Freddie's library and linked into every agent.");
});
it("shared folder with agent links is global, not per-agent", () => {
  const l = classifyLocation([{ managed: false, path: "/h/.agents/skills/2d", foundOn: { agents: ["copilot", "claude"], shared: true } }], L);
  expect(l.label).toBe("Shared folder · all agents"); expect(l.agents).toEqual([]);
  expect(cellVia(l, "claude", "native")).toBe("shared"); expect(cellVia(l, "claude", "hidden")).toBeNull();
});
it("single and multiple agent copies", () => {
  expect(classifyLocation([{ managed: false, path: "/h/.claude/skills/x", foundOn: { agents: ["claude"], shared: false } }], L).label).toBe("Claude only");
  const two = classifyLocation([{ managed: false, path: "/h/.claude/skills/x", foundOn: { agents: ["claude", "codex"], shared: false } }], L);
  expect(two.label).toBe("Claude, Codex"); expect(cellVia(two, "codex", "native")).toBe("own");
});
it("shared plus a separate agent copy", () => {
  const l = classifyLocation([
    { managed: false, path: "/h/.agents/skills/x", foundOn: { agents: [], shared: true } },
    { managed: false, path: "/h/.claude/skills/x", foundOn: { agents: ["claude"], shared: false } },
  ], L);
  expect(l.label).toBe("Shared folder + Claude copy"); expect(cellVia(l, "claude", "native")).toBe("own"); expect(cellVia(l, "codex", "native")).toBe("shared");
});
it("filters", () => {
  const sh = classifyLocation([{ managed: false, path: "/h/.agents/skills/x", foundOn: { agents: [], shared: true } }], L);
  expect(matchesLocFilter("shared", sh, false)).toBe(true); expect(matchesLocFilter("agent", sh, false)).toBe(false);
  expect(matchesLocFilter("problems", sh, true)).toBe(true); expect(visibleToAgent("hidden")).toBe(false);
});
