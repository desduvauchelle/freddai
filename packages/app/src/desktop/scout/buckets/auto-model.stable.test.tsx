// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useScoutAuto } from "./auto-model";
import type { ScoutAutoApi } from "../auto-api";

describe("useScoutAuto", () => {
  it("returns the same object across re-renders (a host push re-renders ScoutApp about once a second) until its content changes", async () => {
    const api = { state: vi.fn(async () => ({ buckets: [] })) } as unknown as ScoutAutoApi;
    const { result, rerender } = renderHook(({ account }) => useScoutAuto({ enabled: true, api, context: { account } }), { initialProps: { account: "a" } });
    await waitFor(() => expect(result.current?.loaded).toBe(true));
    const settled = result.current;
    for (const account of ["a", "b", "c"]) rerender({ account });
    expect(result.current).toBe(settled);
  });
  it("is undefined while disabled", () => {
    const { result } = renderHook(() => useScoutAuto({ enabled: false }));
    expect(result.current).toBeUndefined();
  });
});
