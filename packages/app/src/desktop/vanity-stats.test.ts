import { describe, expect, it } from "vitest";
import { buildGrid, comparisons, computeView, dayKey, formatCost, formatTokens, tileDelta, gridLevel, parseStats, statsWindow, streaks, type StatsResponse } from "./vanity-stats";

const NOW = new Date(2026, 10, 19, 15, 30).getTime(); // Thu 19 Nov 2026, local
const win = statsWindow(NOW);
const n = win.dates.length;
const day = (o: Partial<StatsResponse["days"][number]> = {}) => ({ threads_started: 0, owner_messages: 0, owner_words: 0, turns_completed: 0, ...o });
const stats = (over: Record<number, Partial<StatsResponse["days"][number]>> = {}, hours = new Array<number>(24).fill(0)): StatsResponse =>
  ({ days: Array.from({ length: n }, (_, i) => day(over[i])), hours_today: hours, undated_threads: 0, undated_owner_messages: 0, inferred_threads: 0, inferred_messages: 0 });

describe("statsWindow", () => {
  it("runs Monday 25 weeks back through today with local-midnight boundaries", () => {
    expect(dayKey(win.firstMonday)).toBe("2026-05-25");
    expect(dayKey(win.dates[0])).toBe("2026-05-25");
    expect(dayKey(win.dates[n - 1])).toBe("2026-11-19");
    expect(n).toBe(25 * 7 + 4);
    expect(win.dayStarts).toHaveLength(n + 1);
    expect(win.dayStarts[n]).toBe(new Date(2026, 10, 20).getTime());
    expect(win.hourStarts).toHaveLength(25);
    expect(win.hourStarts[0]).toBe(new Date(2026, 10, 19).getTime());
  });
});
describe("parse", () => {
  it("accepts a valid reply and rejects drift loudly", () => {
    expect(parseStats(stats(), n).days).toHaveLength(n);
    expect(() => parseStats({ date: "x", summary: null }, n)).toThrow(/unexpected shape/);
    expect(() => parseStats(stats(), n + 1)).toThrow(/expected/);
  });
});
describe("streaks", () => {
  it("keeps the current streak open when today is still empty", () => {
    expect(streaks([true, true, false, true, true, false])).toEqual({ current: 2, longest: 2 });
    expect(streaks([true, true, true, false, true])).toEqual({ current: 1, longest: 3 });
    expect(streaks([false, false])).toEqual({ current: 0, longest: 0 });
    expect(streaks([])).toEqual({ current: 0, longest: 0 });
  });
});
describe("buildGrid", () => {
  it("buckets a 26 week Monday-first grid ending on today with future cells", () => {
    const counts = new Array<number>(n).fill(0); counts[n - 1] = 2; counts[n - 11] = 1;
    const g = buildGrid(counts, win);
    expect(g.weeks).toHaveLength(26);
    expect(g.weeks.every(c => c.length === 7)).toBe(true);
    expect(g.weeks[0][0].key).toBe("2026-05-25");
    const last = g.weeks[25];
    expect(last[3]).toMatchObject({ key: "2026-11-19", count: 2, level: 4, future: false });
    expect(last[4].future).toBe(true);
    expect(g.total).toBe(3);
    expect(g.busiest).toEqual({ key: "2026-11-19", count: 2 });
  });
  it("maps counts to levels", () => {
    expect([0, 1, 5, 6, 10].map(c => gridLevel(c, 10))).toEqual([0, 1, 2, 3, 4]);
    expect(gridLevel(3, 0)).toBe(0);
  });
});
describe("computeView", () => {
  it("builds tiles with yesterday and 7-day series, streaks from messages, and average words", () => {
    const view = computeView(stats({ [n - 1]: { threads_started: 2, owner_messages: 4, owner_words: 40, turns_completed: 3 }, [n - 3]: { owner_messages: 1, owner_words: 5 } }), win);
    const t = Object.fromEntries(view.tiles.map(x => [x.key, x]));
    expect(t.threads).toMatchObject({ today: 2, yesterday: 0 });
    expect(t.words.today).toBe(40);
    expect(t.turns.series).toHaveLength(7);
    expect(t.turns.series[6]).toBe(3);
    expect(view.streak).toEqual({ current: 1, longest: 1 });
    expect(view.avgWords).toBe(9); // 45 words / 5 messages
    expect(view.grid.total).toBe(5);
  });
  it("is empty-safe with no messages", () => {
    const view = computeView(stats(), win);
    expect(view.avgWords).toBeNull();
    expect(view.streak).toEqual({ current: 0, longest: 0 });
    expect(view.hours).toHaveLength(24);
    expect(view.hourPeak).toBe(0);
  });
});

it("uses adjacent non-overlapping local date ranges for totals and comparisons", () => {
  const days = stats(Object.fromEntries([0, 1, 6, 7, 13, 14, 29, 30, 59, 60].map(
    offset => [n - 1 - offset, { owner_messages: offset + 1 }],
  )));
  for (const [range, current, previous] of [
    ["Today", 1, 2], ["Yesterday", 2, 0], ["Past week", 10, 22], ["Past month", 77, 91],
  ] as const) {
    const view = computeView(days, win, range);
    expect(view.tiles[1]).toMatchObject({ today: current, yesterday: previous });
  }
});

describe("monthly ranges", () => {
  const m = win.months.length;
  const month = (o: Partial<StatsResponse["days"][number]> = {}) => day(o);
  const withMonths = (over: Record<number, Partial<StatsResponse["days"][number]>>, allTime: Partial<StatsResponse["days"][number]>, extra: Partial<StatsResponse> = {}): StatsResponse =>
    ({ ...stats(), months: Array.from({ length: m }, (_, i) => month(over[i])), all_time: day(allTime), ...extra });
  it("builds 120 calendar months ending with the current one", () => {
    expect(m).toBe(120);
    expect(win.monthStarts).toHaveLength(121);
    expect(win.monthStarts[m]).toBe(new Date(2026, 11, 1).getTime());
    expect(win.months[m - 1].getMonth()).toBe(10);
  });
  it("Past year sums the last 12 months and compares with the 12 before", () => {
    const s = withMonths({ [m - 1]: { owner_messages: 5, threads_started: 2 }, [m - 12]: { owner_messages: 7 }, [m - 13]: { owner_messages: 3 }, [m - 24]: { owner_messages: 4 }, [m - 25]: { owner_messages: 100 } }, { owner_messages: 119 });
    const v = computeView(s, win, "Past year");
    const msgs = v.tiles.find(t => t.key === "messages")!;
    expect(msgs).toMatchObject({ today: 12, yesterday: 7 });
    expect(msgs.series).toHaveLength(12);
    expect(v.hours).toHaveLength(12);
    expect(v.hours[11]).toBe(5);
    expect(v.bucketLabels).toHaveLength(12);
    expect(comparisons["Past year"]).toBe("previous year");
  });
  it("All time uses the unbounded total plus undated messages, with no comparison and monthly buckets from the first activity", () => {
    const s = withMonths({ [m - 30]: { owner_messages: 2 }, [m - 1]: { owner_messages: 1 } }, { owner_messages: 1000, threads_started: 40, owner_words: 9, turns_completed: 3 }, { undated_owner_messages: 8, undated_threads: 2 });
    const v = computeView(s, win, "All time");
    const msgs = v.tiles.find(t => t.key === "messages")!;
    expect(msgs).toMatchObject({ today: 1008, yesterday: 0 });
    expect(msgs.hint).toMatch(/includes 8 older messages with no timestamp/);
    expect(v.tiles.find(t => t.key === "threads")!.today).toBe(42);
    expect(v.tiles.find(t => t.key === "words")!.today).toBe(9);
    expect(tileDelta(msgs, comparisons["All time"])).toEqual({ text: "", trend: "flat" });
    expect(v.hours).toHaveLength(30);
    expect(v.hours[0]).toBe(2);
    expect(v.bucketLabels).toHaveLength(30);
    expect(msgs.series.length).toBeLessThanOrEqual(36);
  });
  it("fails loudly when the host sent no monthly stats", () => {
    expect(() => computeView(stats(), win, "Past year")).toThrow(/monthly stats/);
  });
  it("parseStats validates the months length", () => {
    expect(() => parseStats({ ...stats(), months: [], all_time: day() }, n)).toThrow(/0 months, expected 120/);
    expect(parseStats(withMonths({}, {}), n).months).toHaveLength(120);
  });
});

const mu = (provider: string, model: string, i: number, o: number, cr: number, cw: number, cost: number | null) => ({ provider, model, input_tokens: i, output_tokens: o, cache_read_tokens: cr, cache_write_tokens: cw, cost_usd: cost });
const usageDay = (models: ReturnType<typeof mu>[]) => ({
  input_tokens: models.reduce((a, m) => a + m.input_tokens, 0), output_tokens: models.reduce((a, m) => a + m.output_tokens, 0),
  cache_read_tokens: models.reduce((a, m) => a + m.cache_read_tokens, 0), cache_write_tokens: models.reduce((a, m) => a + m.cache_write_tokens, 0),
  cost_usd: models.reduce((a, m) => a + (m.cost_usd ?? 0), 0), models,
});
const withUsage = (perDay: Record<number, ReturnType<typeof mu>[]>) => {
  const s = stats(Object.fromEntries(Array.from({ length: n }, (_, i) => [i, usageDay(perDay[i] ?? [])])));
  return parseStats(s, n);
};
const byKey = (v: ReturnType<typeof computeView>, k: string) => v.tiles.find(t => t.key === k)!;

describe("usage parsing", () => {
  it("marks usage unavailable when days lack the fields, available when all carry them", () => {
    expect(parseStats(stats(), n).usageAvailable).toBe(false);
    expect(withUsage({}).usageAvailable).toBe(true);
  });
  it("throws when usage fields are malformed", () => {
    const bad = stats(Object.fromEntries(Array.from({ length: n }, (_, i) => [i, { ...usageDay([]), input_tokens: "7" }])) as never);
    expect(() => parseStats(bad, n)).toThrow(/input_tokens/);
    const badModels = stats(Object.fromEntries(Array.from({ length: n }, (_, i) => [i, { ...usageDay([]), models: [{ provider: "x" }] }])) as never);
    expect(() => parseStats(badModels, n)).toThrow(/models/);
  });
});

describe("usage tiles", () => {
  const today = [mu("claude", "claude-opus-4-1-20251001", 100, 50, 900, 0, 2), mu("claude", "claude-haiku-4", 10, 5, 0, 0, 0.1), mu("codex", "gpt-5-codex", 50, 20, 0, 0, null)];
  const yesterday = [mu("claude", "claude-opus-4-1-20251001", 10, 5, 0, 0, 0.5)];
  const s = withUsage({ [n - 1]: today, [n - 2]: yesterday });
  it("computes sent, generated and cost per range, with cache hint and cost coverage", () => {
    const v = computeView(s, win, "Today");
    expect(v.tiles.map(t => t.key).slice(-3)).toEqual(["tokens-sent", "tokens-generated", "cost"]);
    expect(byKey(v, "tokens-sent")).toMatchObject({ today: 1060, yesterday: 10, format: "tokens" });
    expect(byKey(v, "tokens-sent").hint).toBe("85% from cache");
    expect(byKey(v, "tokens-generated")).toMatchObject({ today: 75, yesterday: 5 });
    expect(byKey(v, "cost")).toMatchObject({ today: 2.1, yesterday: 0.5, format: "cost" });
    expect(byKey(v, "cost").hint).toMatch(/excludes codex gpt-5-codex/);
    expect(byKey(v, "tokens-sent").series).toHaveLength(7);
    expect(v.modelsLine).toBe("claude-opus-4-1 93% · gpt-5-codex 6% · claude-haiku-4 1%");
    const yv = computeView(s, win, "Yesterday");
    expect(byKey(yv, "tokens-sent").today).toBe(10);
    expect(byKey(yv, "cost").hint).toMatch(/list prices/);
    const wv = computeView(s, win, "Past week");
    expect(byKey(wv, "tokens-generated").today).toBe(80);
  });
  it("lists at most three models then +N more, and omits the line without usage", () => {
    const many = withUsage({ [n - 1]: [mu("a", "m1", 400, 0, 0, 0, 1), mu("a", "m2", 300, 0, 0, 0, 1), mu("a", "m3", 200, 0, 0, 0, 1), mu("a", "m4", 100, 0, 0, 0, 1)] });
    expect(computeView(many, win, "Today").modelsLine).toBe("m1 40% · m2 30% · m3 20% · +1 more");
    const none = computeView(withUsage({}), win, "Today");
    expect(none.modelsLine).toBeNull();
    expect(byKey(none, "tokens-sent").hint).toBe("No tokens sent in this range");
  });
  it("hides usage tiles when unavailable", () => {
    const v = computeView(parseStats(stats(), n), win, "Today");
    expect(v.tiles.some(t => t.key === "cost" || t.key.startsWith("tokens"))).toBe(false);
    expect(v.modelsLine).toBeNull();
  });
});

describe("formatters", () => {
  it("formats compact tokens including boundaries", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1000)).toBe("1K");
    expect(formatTokens(12_345)).toBe("12.3K");
    expect(formatTokens(999_950)).toBe("1M");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(4_560_000)).toBe("4.56M");
    expect(formatTokens(1_200_000_000)).toBe("1.2B");
  });
  it("formats cost", () => {
    expect(formatCost(0.42)).toBe("$0.42");
    expect(formatCost(12.3)).toBe("$12.30");
    expect(formatCost(999.999)).toBe("$1,000");
    expect(formatCost(1234.56)).toBe("$1,235");
  });
  it("treats a sub-cent cost change as unchanged", () => {
    expect(tileDelta({ format: "cost", today: 1.001, yesterday: 1 }, "yesterday")).toEqual({ text: "same as yesterday", trend: "flat" });
    expect(tileDelta({ format: "cost", today: 3, yesterday: 1.5 }, "yesterday")).toEqual({ text: "+$1.50 vs yesterday", trend: "up" });
  });
});
