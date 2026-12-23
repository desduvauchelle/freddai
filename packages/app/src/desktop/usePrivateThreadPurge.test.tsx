import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PRIVATE_PURGE_GRACE_MS, usePrivateThreadPurge } from "./usePrivateThreadPurge";

const priv = { id: "secret", private: true };
type Props = { openIds: string[]; sessions: { id: string; private?: boolean }[]; loaded: boolean };
function setup(initial: Props) {
  const purge = vi.fn(async (_id: string) => {});
  const onError = vi.fn();
  const hook = renderHook((props: Props) => usePrivateThreadPurge({ ...props, purge, onError }), { initialProps: initial });
  return { purge, onError, ...hook };
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const wait = (ms = PRIVATE_PURGE_GRACE_MS + 50) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("purges exactly once after the thread is closed and stays closed", async () => {
  const { purge, rerender } = setup({ openIds: ["secret"], sessions: [priv], loaded: true });
  await wait();
  expect(purge).not.toHaveBeenCalled(); // still open
  rerender({ openIds: [], sessions: [priv], loaded: true });
  await wait();
  expect(purge).toHaveBeenCalledTimes(1);
  expect(purge).toHaveBeenCalledWith("secret");
  rerender({ openIds: [], sessions: [priv], loaded: true });
  rerender({ openIds: ["other"], sessions: [priv, { id: "other" }], loaded: true });
  await wait();
  expect(purge).toHaveBeenCalledTimes(1);
});

it("purges when another thread takes its slot", async () => {
  const { purge, rerender } = setup({ openIds: ["secret"], sessions: [priv, { id: "b" }], loaded: true });
  rerender({ openIds: ["b"], sessions: [priv, { id: "b" }], loaded: true });
  await wait();
  expect(purge).toHaveBeenCalledWith("secret");
});

it("does not purge when the id reappears within the grace period", async () => {
  const { purge, rerender } = setup({ openIds: ["secret"], sessions: [priv], loaded: true });
  rerender({ openIds: [], sessions: [priv], loaded: true });
  await wait(PRIVATE_PURGE_GRACE_MS - 400);
  rerender({ openIds: ["secret"], sessions: [priv], loaded: true });
  await wait(PRIVATE_PURGE_GRACE_MS * 3);
  expect(purge).not.toHaveBeenCalled();
});

it("does nothing before the snapshot has loaded", async () => {
  const { purge, rerender } = setup({ openIds: [], sessions: [priv], loaded: false });
  await wait(PRIVATE_PURGE_GRACE_MS * 3);
  expect(purge).not.toHaveBeenCalled();
  rerender({ openIds: [], sessions: [priv], loaded: true });
  await wait(PRIVATE_PURGE_GRACE_MS * 3);
  expect(purge).not.toHaveBeenCalled(); // never seen open, so nothing to close
});

it("never touches ordinary threads", async () => {
  const { purge, rerender } = setup({ openIds: ["a"], sessions: [{ id: "a" }], loaded: true });
  rerender({ openIds: [], sessions: [{ id: "a" }], loaded: true });
  await wait();
  expect(purge).not.toHaveBeenCalled();
});

it("reports a failed purge instead of swallowing it, and does not retry in a loop", async () => {
  const purge = vi.fn(async () => { throw new Error("host said no"); });
  const onError = vi.fn();
  const { rerender } = renderHook((p: Props) => usePrivateThreadPurge({ ...p, purge, onError }), { initialProps: { openIds: ["secret"], sessions: [priv], loaded: true } as Props });
  rerender({ openIds: [], sessions: [priv], loaded: true });
  await wait();
  await wait();
  expect(purge).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(String(onError.mock.calls[0][1])).toContain("host said no");
});

it("discard deletes right away and a later close does not purge twice", async () => {
  const { purge, result, rerender } = setup({ openIds: ["secret"], sessions: [priv], loaded: true });
  act(() => result.current.discard("secret"));
  expect(purge).toHaveBeenCalledTimes(1);
  rerender({ openIds: [], sessions: [priv], loaded: true });
  await wait();
  expect(purge).toHaveBeenCalledTimes(1);
});
