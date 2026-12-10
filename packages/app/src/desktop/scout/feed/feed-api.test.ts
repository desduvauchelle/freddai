import { beforeEach, describe, expect, it, vi } from "vitest";

const scoutInvoke = vi.fn();
vi.mock("../scout-invoke", () => ({ scoutInvoke: (...a: unknown[]) => scoutInvoke(...a) }));

import { FEED_PAGE_SIZE, hostFeedApi } from "./feed-api";

/** Pins the request shape against the Tauri command `scout_feed_list(params: Value)`: the args must sit under `params`. */
describe("hostFeedApi.list", () => {
  beforeEach(() => { scoutInvoke.mockReset(); scoutInvoke.mockResolvedValue({ entries: [] }); });

  it("wraps the first page's args in `params`", async () => {
    await hostFeedApi.list({});
    expect(scoutInvoke).toHaveBeenCalledWith("scout_feed_list", { params: { limit: FEED_PAGE_SIZE } });
  });

  it("wraps the cursor in `params` too", async () => {
    await hostFeedApi.list({ limit: 5, before: "2026-12-01T00:00:00Z" });
    expect(scoutInvoke).toHaveBeenCalledWith("scout_feed_list", { params: { limit: 5, before: "2026-12-01T00:00:00Z" } });
  });
});
