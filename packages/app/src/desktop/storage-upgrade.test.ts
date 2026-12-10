import { describe, expect, it } from "vitest";
import { isStorageStartPausedError, isStorageUpgradingError, storageUpgradeProgress, STORAGE_START_PAUSED } from "./storage-upgrade";

describe("storage upgrade", () => {
  it("formats progress only when the total is known", () => {
    expect(storageUpgradeProgress({ done: 1234, total: 5000, unit: "threads" })).toBe("1,234 of 5,000 threads");
    expect(storageUpgradeProgress({ done: 3, total: 0, unit: "threads" })).toBe("");
  });
  it("recognises the host's upgrading error", () => {
    expect(isStorageUpgradingError("Upgrading storage…")).toBe(true);
    expect(isStorageUpgradingError(new Error("Background host did not start"))).toBe(false);
  });
  it("recognises the paused-after-storage-error text so polls do not re-surface it", () => {
    expect(isStorageStartPausedError(`${STORAGE_START_PAUSED} storage.open_failed: bad`)).toBe(true);
    expect(isStorageStartPausedError("Upgrading storage…")).toBe(false);
  });
});
