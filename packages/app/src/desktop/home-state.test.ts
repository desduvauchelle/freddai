import { describe, expect, it } from "vitest";
import { orderHomeRecent } from "./home-state";

const t = (id: string, status: string, updated: number, pinned = false) => ({ id, status, updated, pinned }) as never as Parameters<typeof orderHomeRecent>[0][number] & { id: string };
const ids = (rows: { id?: string }[]) => rows.map(r => r.id);

describe("orderHomeRecent", () => {
  const rows = [
    t("recent", "done", 100), t("pin", "done", 5, true), t("run", "running", 4), t("runpin", "running", 1, true),
    t("start", "starting", 3), t("wait", "waiting", 90), t("old", "done", 50),
  ];
  it("orders running+pinned, running, pinned, then recent (waiting is not running)", () => {
    expect(ids(orderHomeRecent(rows))).toEqual(["runpin", "run", "start", "pin", "recent", "wait", "old"]);
  });
  it("keeps recency within tiers", () => {
    expect(ids(orderHomeRecent([t("p1", "done", 1, true), t("p2", "done", 9, true), t("r1", "running", 2), t("r2", "running", 8)]))).toEqual(["r2", "r1", "p2", "p1"]);
  });
  it("sorting before slicing keeps running and pinned threads under a limit", () => {
    const many = [...Array.from({ length: 12 }, (_, i) => t(`n${i}`, "done", 1000 - i)), t("oldrun", "running", 1), t("oldpin", "done", 2, true)];
    expect(ids(orderHomeRecent(many).slice(0, 3))).toEqual(["oldrun", "oldpin", "n0"]);
  });
  it("does not mutate input", () => {
    const input = [t("a", "done", 1), t("b", "running", 0)];
    orderHomeRecent(input);
    expect(ids(input)).toEqual(["a", "b"]);
  });
});
