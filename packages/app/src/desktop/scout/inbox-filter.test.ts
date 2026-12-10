import { describe, expect, it, vi } from "vitest";
import { ALL_INBOXES, INBOX_FILTER_KEY, inboxFilterName, inboxMatchesAccount, inboxMatchesBucket, inboxMatchesSource, inboxOptions, inboxShortName, needYouCounts, readInboxFilter, resolveInboxFilter, writeInboxFilter } from "./inbox-filter";
import { makeTestState } from "./overview/test-state";
import type { Source } from "./types";

const sources = makeTestState().items.sources;
const src = (over: Partial<Source> & { id: string }): Source => ({ kind: "gmail", account: `${over.id}@x.example`, label: `Gmail · ${over.id}`, syncState: "live", paused: false, ...over });

describe("inbox filter model", () => {
  it("uses the storage key the phone reads too", () => { expect(INBOX_FILTER_KEY).toBe("freddai.scout.inboxFilter"); expect(ALL_INBOXES).toBe("all"); });

  it("names an inbox by nickname, else its address", () => {
    expect(inboxShortName(sources.find(s => s.id === "s-gmail-pa")!)).toBe("PA - Board");
    expect(inboxShortName(sources.find(s => s.id === "s-gmail-lc")!)).toBe("luc@livecase.example");
    expect(inboxShortName(src({ id: "a", nickname: "  ", account: "a@x.example" }))).toBe("a@x.example");
  });

  it("lists only switched-on mail inboxes, once per name", () => {
    const list = [src({ id: "a" }), src({ id: "b", paused: true }), src({ id: "c", removed: true }), src({ id: "d", kind: "slack" }), src({ id: "e", account: "a@x.example" }), src({ id: "f" })];
    expect(inboxOptions(list).map(o => o.id)).toEqual(["a", "f"]);
    expect(inboxOptions(undefined)).toEqual([]);
  });

  it("falls back to all for an unknown, removed or switched-off id", () => {
    const options = inboxOptions([src({ id: "a" }), src({ id: "b" }), src({ id: "off", paused: true })]);
    expect(resolveInboxFilter("b", options)).toBe("b");
    expect(resolveInboxFilter("gone", options)).toBe("all");
    expect(resolveInboxFilter("off", options)).toBe("all");
    expect(resolveInboxFilter(null, options)).toBe("all");
    expect(resolveInboxFilter("all", options)).toBe("all");
  });

  it("matches rows by their own inbox: all keeps everything, one inbox keeps only its rows (rows with no inbox only under all)", () => {
    expect(inboxMatchesSource("all", undefined)).toBe(true);
    expect(inboxMatchesSource("a", "a")).toBe(true);
    expect(inboxMatchesSource("a", "b")).toBe(false);
    expect(inboxMatchesSource("a", undefined)).toBe(false);
  });

  it("matches buckets strictly: a several-inbox bucket shows for any of its inboxes, an unbound one only under all", () => {
    expect(inboxMatchesBucket("a", { sourceIds: ["a", "b"] })).toBe(true);
    expect(inboxMatchesBucket("b", { sourceIds: ["a"] })).toBe(false);
    expect(inboxMatchesBucket("a", { sourceIds: [] })).toBe(false);
    expect(inboxMatchesBucket("all", { sourceIds: [] })).toBe(true);
  });

  it("matches a row known only by its address, ignoring case and spaces", () => {
    expect(inboxMatchesAccount("s-gmail-lc", sources, " LUC@livecase.example ")).toBe(true);
    expect(inboxMatchesAccount("s-gmail-lc", sources, "pa@school.example")).toBe(false);
    expect(inboxMatchesAccount("s-gmail-lc", sources, undefined)).toBe(false);
    expect(inboxMatchesAccount("all", sources, undefined)).toBe(true);
    expect(inboxMatchesAccount("unknown", sources, "luc@livecase.example")).toBe(false);
  });

  it("counts need-you items per inbox and in total", () => {
    expect(needYouCounts([{ sourceId: "a", status: "to_check" }, { sourceId: "a", status: "needs_review" }, { sourceId: "b", status: "to_check" }, { sourceId: "b", status: "done" }])).toEqual({ all: 3, a: 2, b: 1 });
  });

  it("names the filtered inbox for empty states", () => {
    expect(inboxFilterName("a", [{ id: "a", name: "Alpha" }])).toBe("Alpha");
    expect(inboxFilterName("all", [{ id: "a", name: "Alpha" }])).toBeUndefined();
  });

  it("reads and writes storage; a broken store never throws and write errors are returned", () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
    expect(readInboxFilter(storage)).toBe("all");
    expect(writeInboxFilter(storage, "s1")).toBeUndefined();
    expect(readInboxFilter(storage)).toBe("s1");
    expect(mem.get("freddai.scout.inboxFilter")).toBe("s1");
    const broken = { getItem: vi.fn(() => { throw new Error("denied"); }), setItem: vi.fn(() => { throw new Error("quota"); }) };
    expect(readInboxFilter(broken)).toBe("all");
    expect(writeInboxFilter(broken, "s1")).toBe("quota");
  });
});
